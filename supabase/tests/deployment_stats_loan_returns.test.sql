-- Proof for D6 of docs/brainstorms/2026-11-10-stats-correctness-plan.md (compute_deployment_stats section 1e, hunk (d)) as REPLACED by the loan
-- follow-ups (#1908, supabase/migrations/20261125120100_stats_loans_by_detachment.sql, C10): the borrowed -> on_duty flip of a loan return is not
-- "status_change_unfiled" when a loan NAMES it (guard_movement_reports.return_status_audit_id, written by gm_return_borrowed and by
-- cron_return_due_borrowed in the transaction that flipped the guard). The old inference (same guard, changed_at = returned_at, actor NULL or
-- = returned_by) is GONE: a flip with the same actor at the same instant as an unrelated stamp is counted, which this file demonstrates where
-- it used to demonstrate the false attribution. Everything without a link stays unfiled: a manual flip, a return before the link existed, a flip
-- at another instant, a flip with no stamp. Fixtures name the link with pg_temp.link(n) where the real writers would have. Run by `supabase test db`.
--   1. a real cron_return_due_borrowed() call: the flip is not counted
--   2. manual flip before a no-op cron return (stamp 60 s later, no audit row): counted; a null-actor flip at another instant: counted
--   3. the app: (a) the pair of gm_return_borrowed (flip actor = returned_by, one instant) NOT counted when linked, COUNTED when not (the
--      false attribution is gone); (b) returned_by NULL with an actor
--      (the legacy two-statement code): counted; (c) returned_by is someone else: counted; (d) manual flip, then the same actor's no-op
--      Return now 60 s later: counted
--   4. partial writes: only the flip (counted); only the stamp (nothing to count)
--   5. the cron meets a raising trigger on the second guard's loan: only THAT guard rolls back (no flip without its stamp), the guard
--      before it is still returned, the count is the loans actually stamped (O25, migration 20261118120200)
--   6. one filed cron return of a sole restorable loan: one flip, not counted; two open loans of one guard: both stamped, the guard
--      untouched, no flip at all, one several_loans notice
--   7. on_duty -> borrowed with the same instants: unchanged (counted)
--   8. mutation controls on COPIES of the body (replace() on pg_get_functiondef text): hunk (d) stripped => the cron flip counts again;
--      the new returned_by clause stripped => the app pair of 3(a) counts again
--   9. end to end with the REAL gm_return_borrowed as an admin: the flip is filed, movement_in does not move, loans_returned goes up by 1
--  10. R3 / O21: the filing admin's account is deleted afterwards: the flip stays filed; a NULL returned_by with an actor stays counted;
--      returned_by has no foreign key
--  11. a stamp-only close, then a manual fix by another actor at a later instant: the manual flip IS counted
--  12. the former known limitation (a manual flip and a stamp-only return in ONE transaction by the same actor) is FIXED: counted
-- Timestamps are set EXPLICITLY (pgTAP runs in one transaction, so now() is constant; the cron cases use that constant on purpose).
-- Synthetic fixtures only; everything rolls back. Keep `plan(n)` in step.
begin;
create extension if not exists pgtap with schema extensions;
select plan(57);

-- ---- fixtures: a guard pool + detachment, helpers ----
insert into public.clients (id, name) values ('e7e7e7e7-0000-4000-8000-0000000000c2', 'pgtap-loan client');
insert into public.detachments (id, name, area, city, client_id, start_date, status, reliever_ratio) values
  ('e7e7e7e7-0000-4000-8000-0000000000b2', 'pgtap-loan detachment', 'NCR', 'Pgtap City', 'e7e7e7e7-0000-4000-8000-0000000000c2', '2025-01-01', 'operational', '4:1');
create function pg_temp.g(n int) returns uuid language sql as $f$ select ('e7e7e7e7-0000-4000-8000-0000000004' || lpad(n::text, 2, '0'))::uuid $f$;
create function pg_temp.m(n int) returns uuid language sql as $f$ select ('e7e7e7e7-0000-4000-8000-0000000005' || lpad(n::text, 2, '0'))::uuid $f$;
insert into public.employees (id, employee_type, status, detachment_id, first_name, last_name)
select pg_temp.g(n), 'guard', 'on_duty', 'e7e7e7e7-0000-4000-8000-0000000000b2', 'pgtap', 'loan' || n from generate_series(1, 16) n;
-- two real admin accounts (the end-to-end arms call gm_return_borrowed as them; the other arms use the same ids as plain audit actors)
insert into auth.users (id, email, aud, role) values
  ('e7e7e7e7-0000-4000-8000-0000000000a1', 'pgtap-loan-admin-a@pgtap.invalid', 'authenticated', 'authenticated'),
  ('e7e7e7e7-0000-4000-8000-0000000000a2', 'pgtap-loan-admin-b@pgtap.invalid', 'authenticated', 'authenticated');
update public.profiles set roles = array['admin'], admin_classifications = array['deployment'], status = 'active' where id in ('e7e7e7e7-0000-4000-8000-0000000000a1', 'e7e7e7e7-0000-4000-8000-0000000000a2');

-- The audit trigger would stamp now() on every loan, and that entry would "account" for the cron's flip by itself (tier b), hiding the very
-- thing under test. The fixtures need no audit entries.
alter table public.guard_movement_reports disable trigger trg_guard_movement_audit;

-- a loan of guard n: borrowed, reviewed long before any flip of this test (so tier (c) of 1e never accounts for a flip), returned_at as given.
-- expected_return is far in the past, so a real cron_return_due_borrowed() call picks every unstamped one up.
create function pg_temp.loan(n int, guard int, ret timestamptz) returns void language sql as $f$
  insert into public.guard_movement_reports (id, guard_id, detachment_id, prior_detachment_id, movement_type, effective_date, expected_return,
                                             review_status, submitted_by, reviewed_at, prior_status, notes, created_at, returned_at)
  values (pg_temp.m(n), pg_temp.g(guard), 'e7e7e7e7-0000-4000-8000-0000000000b2', 'e7e7e7e7-0000-4000-8000-0000000000b2', 'on_duty_borrowed',
          '2026-01-01', '2026-01-02', 'borrowed', '00000000-0000-0000-0000-0000000005a5', '2026-01-01 00:00+00', 'on_duty', 'pgtap loan ' || n,
          '2026-01-01 00:00+00', ret)
$f$;
-- guard n is out on loan (employees.status borrowed) without leaving an audit row of its own
create function pg_temp.out_on_loan(guard int) returns void language sql as $f$
  update public.employees set status = 'borrowed' where id = pg_temp.g(guard);
  delete from public.employees_status_audit where employee_id = pg_temp.g(guard);
$f$;
-- who returned loan n (the column gm_return_borrowed writes)
create function pg_temp.by(n int, uid uuid) returns void language sql as $f$
  update public.guard_movement_reports set returned_by = uid where id = pg_temp.m(n)
$f$;
-- the day's app figure for a key, the 'total' dim only (0 when no row)
create function pg_temp.fig(d date, k text) returns numeric language sql as $f$
  select coalesce(sum(value), 0) from public.deployment_stat_daily where day = d and metric_key = k and source = 'app' and dim = 'total'
$f$;
-- what the real writers do: loan n names the borrowed -> on_duty flip of its guard at exactly its returned_at (the guard trigger validates it)
create function pg_temp.link(n int) returns void language sql as $f$
  update public.guard_movement_reports l set return_status_audit_id =
    (select a.id from public.employees_status_audit a
      where a.employee_id = l.guard_id and a.old_status = 'borrowed' and a.new_status = 'on_duty' and a.changed_at = l.returned_at order by a.id limit 1)
   where l.id = pg_temp.m(n)
$f$;
-- a status audit row at an explicit instant
create function pg_temp.flip(guard int, o text, n text, actor uuid, at timestamptz) returns void language sql as $f$
  insert into public.employees_status_audit (employee_id, old_status, new_status, changed_by, changed_at) values (pg_temp.g(guard), o, n, actor, at)
$f$;
create function pg_temp.today() returns date language sql as $f$ select (now() at time zone 'Asia/Manila')::date $f$;
-- recompute one day with the named function and read its status_change_unfiled rows: 'on_duty=<n> borrowed=<n> total=<n>'
create function pg_temp.uf(d date, fn text default 'compute_deployment_stats') returns text language plpgsql as $f$
declare v text;
begin
  execute format('select public.%I($1)', fn) using d;
  select 'on_duty=' || coalesce(max(value) filter (where dim = 'on_duty'), 0)::int
         || ' borrowed=' || coalesce(max(value) filter (where dim = 'borrowed'), 0)::int
         || ' total=' || coalesce(max(value) filter (where dim = 'total'), 0)::int
    into v from public.deployment_stat_daily where day = d and metric_key = 'status_change_unfiled' and source = 'app';
  return v;
end $f$;
-- a clean slate: nothing borrowed, no audit rows, none of this test's loans
create function pg_temp.reset() returns void language sql as $f$
  delete from public.guard_movement_reports where notes like 'pgtap loan %';
  update public.employees set status = 'on_duty' where id in (select pg_temp.g(n) from generate_series(1, 16) n);
  delete from public.employees_status_audit;
$f$;
-- loans of the pipeline DB that are not this test's must not be picked up by a real cron call
update public.guard_movement_reports set returned_at = '2000-01-01 00:00+00'
 where movement_type = 'on_duty_borrowed' and review_status = 'borrowed' and returned_at is null and (notes is null or notes not like 'pgtap loan %');
select pg_temp.reset();

-- ============================================================================================================
-- 1. the real cron return: the flip is not counted
-- ============================================================================================================
select pg_temp.out_on_loan(1);
select pg_temp.loan(1, 1, null);
select is(public.cron_return_due_borrowed(), 1, 'fixture check: the cron returned the one due loan');
select is((select count(*)::int from public.employees_status_audit a join public.guard_movement_reports l on l.id = pg_temp.m(1)
            where a.employee_id = pg_temp.g(1) and a.old_status = 'borrowed' and a.new_status = 'on_duty' and a.changed_by is null
              and l.returned_at = a.changed_at), 1, 'fixture check: one null-actor borrowed -> on_duty audit row whose changed_at is exactly the loan''s returned_at');
select is(pg_temp.uf(pg_temp.today()), 'on_duty=0 borrowed=0 total=0', 'cron return => the flip is NOT counted as an unfiled status change');

-- ============================================================================================================
-- 2. a manual flip before a no-op cron return, and a null-actor flip at another instant: both counted
-- ============================================================================================================
select pg_temp.reset();
select pg_temp.out_on_loan(2);
select pg_temp.flip(2, 'borrowed', 'on_duty', 'e7e7e7e7-0000-4000-8000-0000000000a1', '2026-10-02 03:00+00');   -- admin flip at T0
select pg_temp.loan(2, 2, '2026-10-02 03:01+00');                                                               -- the no-op cron stamp 60 s later, no audit row
select is(pg_temp.uf('2026-10-02'), 'on_duty=1 borrowed=0 total=1', 'manual flip, then a no-op cron return 60 s later => the manual flip IS counted');

select pg_temp.reset();
select pg_temp.flip(3, 'borrowed', 'on_duty', null, '2026-10-03 03:00+00');                                      -- no actor, but not the stamp's instant
select pg_temp.loan(3, 3, '2026-10-03 03:00:01+00');
select is(pg_temp.uf('2026-10-03'), 'on_duty=1 borrowed=0 total=1', 'null-actor flip one second away from the stamp => counted (exact equality, no tolerance)');

select pg_temp.reset();
select pg_temp.flip(3, 'borrowed', 'on_duty', null, '2026-10-03 03:00+00');
select pg_temp.loan(3, 3, '2026-10-03 03:00+00');
select is(pg_temp.uf('2026-10-03'), 'on_duty=1 borrowed=0 total=1', 'the same pair at ONE instant with no link => COUNTED (no instant inference any more)');
select pg_temp.link(3);
select is(pg_temp.uf('2026-10-03'), 'on_duty=0 borrowed=0 total=0', 'the same pair once the loan names the flip (what the cron writes) => not counted');

select pg_temp.reset();
select pg_temp.flip(3, 'borrowed', 'on_duty', null, '2026-10-03 03:00+00');
select pg_temp.loan(3, 4, '2026-10-03 03:00+00');                                                               -- the stamp is on ANOTHER guard's loan
select is(pg_temp.uf('2026-10-03'), 'on_duty=1 borrowed=0 total=1', 'a stamp on another guard''s loan hides nothing');

select pg_temp.reset();
select pg_temp.flip(3, 'borrowed', 'on_duty', null, '2026-10-03 03:00+00');
select pg_temp.loan(3, 3, '2026-10-03 03:00+00');
update public.guard_movement_reports set movement_type = 'assignment_order', prior_status = 'borrowed' where id = pg_temp.m(3);
select is(pg_temp.uf('2026-10-03'), 'on_duty=1 borrowed=0 total=1', 'only an on_duty_borrowed loan can account for the flip');

-- ============================================================================================================
-- 3. the app's "Return now": filed only when the stamp names the flip's actor
-- ============================================================================================================
select pg_temp.reset();
select pg_temp.flip(4, 'borrowed', 'on_duty', 'e7e7e7e7-0000-4000-8000-0000000000a1', '2026-10-04 03:00+00');   -- (a) the pair gm_return_borrowed writes: actor = returned_by, one instant
select pg_temp.loan(4, 4, '2026-10-04 03:00+00');
select pg_temp.by(4, 'e7e7e7e7-0000-4000-8000-0000000000a1');
select is(pg_temp.uf('2026-10-04'), 'on_duty=1 borrowed=0 total=1', '(a) same actor, same instant, but the loan does not name the flip => COUNTED: the false attribution is gone (#1908)');
select pg_temp.link(4);
select is(pg_temp.uf('2026-10-04'), 'on_duty=0 borrowed=0 total=0', '(a) the pair gm_return_borrowed writes (the loan names the flip) => NOT counted: Return now is filed');

select pg_temp.reset();
select pg_temp.flip(4, 'borrowed', 'on_duty', 'e7e7e7e7-0000-4000-8000-0000000000a1', '2026-10-04 03:00+00');   -- (b) legacy two-statement code: actor set, returned_by NULL
select pg_temp.loan(4, 4, '2026-10-04 03:00+00');
select is(pg_temp.uf('2026-10-04'), 'on_duty=1 borrowed=0 total=1', '(b) returned_by NULL with an actor (a return pressed before 4b) => counted');

select pg_temp.reset();
select pg_temp.flip(4, 'borrowed', 'on_duty', 'e7e7e7e7-0000-4000-8000-0000000000a1', '2026-10-04 03:00+00');   -- (c) the stamp names someone else
select pg_temp.loan(4, 4, '2026-10-04 03:00+00');
select pg_temp.by(4, 'e7e7e7e7-0000-4000-8000-0000000000a2');
select is(pg_temp.uf('2026-10-04'), 'on_duty=1 borrowed=0 total=1', '(c) returned_by is not the flip''s actor => counted');

select pg_temp.reset();
select pg_temp.flip(5, 'borrowed', 'on_duty', 'e7e7e7e7-0000-4000-8000-0000000000a1', '2026-10-05 03:00+00');   -- (d) manual flip by the admin ...
select pg_temp.loan(5, 5, '2026-10-05 03:01+00');                                                               -- ... then the same admin's no-op Return now, 60 s later
select pg_temp.by(5, 'e7e7e7e7-0000-4000-8000-0000000000a1');
select is(pg_temp.uf('2026-10-05'), 'on_duty=1 borrowed=0 total=1', '(d) manual flip, then a no-op Return now by the same actor 60 s later (instants differ) => counted');

-- ============================================================================================================
-- 4. partial writes
-- ============================================================================================================
select pg_temp.reset();
select pg_temp.flip(6, 'borrowed', 'on_duty', null, '2026-10-06 03:00+00');                                      -- only the flip: the loan is not stamped
select pg_temp.loan(6, 6, null);
select is(pg_temp.uf('2026-10-06'), 'on_duty=1 borrowed=0 total=1', 'only the flip (loan never stamped) => counted');

select pg_temp.reset();
select pg_temp.loan(7, 7, '2026-10-07 03:00+00');                                                               -- only the stamp: no audit row at all
select is(pg_temp.uf('2026-10-07'), 'on_duty=0 borrowed=0 total=0', 'only the stamp (no flip) => nothing to count');
select is((select count(*)::int from public.employees_status_audit), 0, 'fixture check: the stamp alone wrote no audit row');

-- ============================================================================================================
-- 5. the cron meets a raising trigger on the SECOND guard's loan: that guard alone rolls back (O25)
-- ============================================================================================================
select pg_temp.reset();
select pg_temp.out_on_loan(8);
select pg_temp.out_on_loan(9);
select pg_temp.loan(21, 8, null);
select pg_temp.loan(22, 9, null);
create function public.zz_pgtap_loan_abort() returns trigger language plpgsql as $f$
begin
  -- count the stamps of this test's two loans; raise on the second, whichever loan the loop reaches second
  IF new.id IN (pg_temp.m(21), pg_temp.m(22)) AND old.returned_at IS NULL AND new.returned_at IS NOT NULL THEN
    PERFORM set_config('pgtap.loan_stamps', (coalesce(nullif(current_setting('pgtap.loan_stamps', true), ''), '0')::int + 1)::text, true);
    IF current_setting('pgtap.loan_stamps')::int = 2 THEN
      RAISE EXCEPTION 'pgtap loan abort';
    END IF;
  END IF;
  RETURN new;
END $f$;
create trigger zz_pgtap_loan_abort before update of returned_at on public.guard_movement_reports
  for each row execute function public.zz_pgtap_loan_abort();
-- the cron visits guards ORDER BY guard_id, so guard 8 (loan 21) is stamped first and the trigger raises on guard 9 (loan 22)
select is(public.cron_return_due_borrowed(), 1, 'the call survives the failing guard (a WARNING only) and counts just the loan actually stamped');
select is((select string_agg((returned_at is not null)::text, ',' order by id) from public.guard_movement_reports where id in (pg_temp.m(21), pg_temp.m(22))), 'true,false',
  'guard 8''s loan is stamped; guard 9''s stamp was rolled back with its own guard only');
select is((select string_agg(status, ',' order by id) from public.employees where id in (pg_temp.g(8), pg_temp.g(9))), 'on_duty,borrowed',
  'guard 8 was returned; guard 9 is still borrowed (no flip without its stamp)');
select is((select count(*)::int from public.employees_status_audit where employee_id = pg_temp.g(8))::text || '|' ||
          (select count(*)::int from public.employees_status_audit where employee_id = pg_temp.g(9))::text, '1|0', 'guard 9 left no audit row behind; guard 8 has its one');
-- control: without the trigger the next call returns the guard that was skipped, so the skip above came from the trigger
drop trigger zz_pgtap_loan_abort on public.guard_movement_reports;
select is(public.cron_return_due_borrowed(), 1, 'control: without the raising trigger the next call returns the skipped guard');
select is(pg_temp.uf(pg_temp.today()), 'on_duty=0 borrowed=0 total=0', 'control: two cron returns of two guards in one run => neither flip is counted');

-- ============================================================================================================
-- 6. one filed cron return of a sole restorable loan; two open loans of one guard are only stamped
-- ============================================================================================================
select pg_temp.reset();
select pg_temp.out_on_loan(10);
select pg_temp.loan(31, 10, null);                                                                               -- ONE restorable loan: sole open loan, prior_status on_duty, guard in the loan's state
select is(public.cron_return_due_borrowed(), 1, 'fixture check: the sole restorable loan was stamped');
select is((select count(*)::int from public.employees_status_audit where employee_id = pg_temp.g(10) and old_status = 'borrowed' and new_status = 'on_duty'), 1,
  'fixture check: ONE borrowed -> on_duty flip');
select is((select count(*)::int from public.guard_movement_reports l join public.employees_status_audit a on a.employee_id = l.guard_id
            where l.id = pg_temp.m(31) and l.returned_at = a.changed_at), 1, 'fixture check: the stamp and the flip carry the same instant');
select is(pg_temp.uf(pg_temp.today()), 'on_duty=0 borrowed=0 total=0', 'one filed cron return => the one flip is not counted');

-- the ORIGINAL two-loan fixture: the new cron stamps both and leaves the guard alone (no flip), and says so in one notice
select pg_temp.reset();
select pg_temp.out_on_loan(13);
select pg_temp.loan(33, 13, null);
select pg_temp.loan(34, 13, null);
select is(public.cron_return_due_borrowed(), 2, 'two open loans of one guard: both due loans are stamped');
select is((select count(*)::int from public.employees_status_audit where employee_id = pg_temp.g(13)), 0, 'the guard was not moved: no audit row at all');
select is((select status from public.employees where id = pg_temp.g(13)), 'borrowed', 'the guard is still borrowed (stamp-only)');
select is((select count(*)::int from public.admin_notifications where type = 'deployment.loan_return_check' and resource_id = pg_temp.g(13)
              and payload->>'reason' = 'several_loans'), 1, 'one several_loans notice for the guard');
select is(pg_temp.uf(pg_temp.today()), 'on_duty=0 borrowed=0 total=0', 'a stamp-only close writes no flip, so nothing is counted');

-- ============================================================================================================
-- 7. on_duty -> borrowed is unchanged
-- ============================================================================================================
select pg_temp.reset();
select pg_temp.flip(11, 'on_duty', 'borrowed', null, '2026-10-11 03:00+00');
select pg_temp.loan(11, 11, '2026-10-11 03:00+00');                                                             -- even with a stamp at the same instant
select is(pg_temp.uf('2026-10-11'), 'on_duty=0 borrowed=1 total=1', 'on_duty -> borrowed (null actor, same instant as a stamp) => still counted');

select pg_temp.reset();
select pg_temp.flip(11, 'borrowed', 'suspended', null, '2026-10-11 03:00+00');                                  -- leaving the loan for another status is not a return
select pg_temp.loan(11, 11, '2026-10-11 03:00+00');
select is(pg_temp.uf('2026-10-11'), 'on_duty=0 borrowed=0 total=1', 'borrowed -> suspended (null actor, same instant as a stamp) => counted: only a flip back on duty is a return');

-- ============================================================================================================
-- 8. mutation controls: the same scenarios against copies of compute with the hunk changed
-- ============================================================================================================
-- the copies are built from the LIVE definition with replace() (a literal substitution: no $ / backslash patterns), executed under scratch names
do $mut$
declare
  v_def   text := pg_get_functiondef('public.compute_deployment_stats(date)'::regprocedure);
  v_hunk  text := E'\n      AND NOT EXISTS (SELECT 1 FROM guard_movement_reports l WHERE l.return_status_audit_id = a.id)';
  v_old   text := $h$
      AND NOT (a.old_status = 'borrowed' AND a.new_status = 'on_duty' AND EXISTS (
        SELECT 1 FROM guard_movement_reports l
         WHERE l.guard_id = a.employee_id AND l.movement_type = 'on_duty_borrowed' AND l.returned_at = a.changed_at
           AND (a.changed_by IS NULL OR a.changed_by = l.returned_by)))$h$;
  v_copy  text;
begin
  -- mutant 1: hunk (d) stripped altogether
  v_copy := replace(replace(v_def, v_hunk, ''), 'FUNCTION public.compute_deployment_stats(', 'FUNCTION public.zz_compute_without_hunk_d(');
  IF v_copy = v_def OR position('zz_compute_without_hunk_d' in v_copy) = 0 OR position(v_hunk in v_def) = 0 THEN
    RAISE EXCEPTION 'mutation control: the hunk or the function header was not found in the live definition';
  END IF;
  EXECUTE v_copy;
  -- mutant 2: the link predicate replaced by the OLD instant + actor inference (what 20261118120300 did)
  v_copy := replace(replace(v_def, v_hunk, v_old), 'FUNCTION public.compute_deployment_stats(', 'FUNCTION public.zz_compute_with_old_inference(');
  IF v_copy = v_def OR position('zz_compute_with_old_inference' in v_copy) = 0 OR position(v_hunk in v_def) = 0 THEN
    RAISE EXCEPTION 'mutation control: the link hunk was not found in the live definition';
  END IF;
  EXECUTE v_copy;
end $mut$;
select ok((select p.prosrc not like '%l.return_status_audit_id = a.id%' and p.prosrc like '%status_change_unfiled%'
             from pg_proc p where p.proname = 'zz_compute_without_hunk_d' and p.pronamespace = 'public'::regnamespace),
  'copy 1 has no hunk (d) and is otherwise a compute body');
select is((select replace(r.prosrc, E'\n      AND NOT EXISTS (SELECT 1 FROM guard_movement_reports l WHERE l.return_status_audit_id = a.id)', '')
                    = c.prosrc
             from pg_proc r, pg_proc c
            where r.oid = 'public.compute_deployment_stats(date)'::regprocedure
              and c.proname = 'zz_compute_without_hunk_d' and c.pronamespace = 'public'::regnamespace)::text,
  'true', 'copy 1 equals the live body minus exactly hunk (d)');
select is((select replace(r.prosrc, E'\n      AND NOT EXISTS (SELECT 1 FROM guard_movement_reports l WHERE l.return_status_audit_id = a.id)',
                            E'\n      AND NOT (a.old_status = ''borrowed'' AND a.new_status = ''on_duty'' AND EXISTS (\n        SELECT 1 FROM guard_movement_reports l\n         WHERE l.guard_id = a.employee_id AND l.movement_type = ''on_duty_borrowed'' AND l.returned_at = a.changed_at\n           AND (a.changed_by IS NULL OR a.changed_by = l.returned_by)))') = c.prosrc
             from pg_proc r, pg_proc c
            where r.oid = 'public.compute_deployment_stats(date)'::regprocedure
              and c.proname = 'zz_compute_with_old_inference' and c.pronamespace = 'public'::regnamespace)::text,
  'true', 'copy 2 equals the live body with exactly the link predicate replaced by the old instant + actor inference');

select pg_temp.reset();
select pg_temp.out_on_loan(12);
select pg_temp.loan(41, 12, null);
select is(public.cron_return_due_borrowed(), 1, 'fixture check: the cron returned the loan');
select is(pg_temp.uf(pg_temp.today(), 'zz_compute_without_hunk_d'), 'on_duty=1 borrowed=0 total=1', 'MUTANT 1 (hunk (d) stripped): the cron flip counts as unfiled again');
select is(pg_temp.uf(pg_temp.today()), 'on_duty=0 borrowed=0 total=0', 'the real compute on the same data: not counted');

select pg_temp.reset();
select pg_temp.flip(4, 'borrowed', 'on_duty', 'e7e7e7e7-0000-4000-8000-0000000000a1', '2026-10-04 03:00+00');
select pg_temp.loan(4, 4, '2026-10-04 03:00+00');
select pg_temp.by(4, 'e7e7e7e7-0000-4000-8000-0000000000a1');
select is(pg_temp.uf('2026-10-04', 'zz_compute_with_old_inference'), 'on_duty=0 borrowed=0 total=0', 'MUTANT 2 (the old inference restored): the unrelated same-actor same-instant flip is hidden again');
select is(pg_temp.uf('2026-10-04'), 'on_duty=1 borrowed=0 total=1', 'the real compute on the same data (no link): counted, the false attribution is gone');

-- ============================================================================================================
-- 9. end to end: the REAL gm_return_borrowed as an admin, then the real compute
-- ============================================================================================================
select pg_temp.reset();
select pg_temp.out_on_loan(1);
select pg_temp.loan(51, 1, null);
select pg_temp.uf(pg_temp.today());
create temp table t_e2e(k text primary key, v numeric);
grant all on t_e2e to authenticated;
insert into t_e2e values ('in_before', pg_temp.fig(pg_temp.today(), 'movement_in')), ('ret_before', pg_temp.fig(pg_temp.today(), 'loans_returned')),
                         ('start_before', pg_temp.fig(pg_temp.today(), 'loans_started'));
create temp table t_r(k text primary key, reply jsonb);
grant all on t_r to authenticated, service_role, anon;
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"e7e7e7e7-0000-4000-8000-0000000000a1","role":"authenticated"}', true);
insert into t_r values ('e2e', public.gm_return_borrowed(pg_temp.m(51)));
reset role;
select is((select reply->>'status' from t_r where k = 'e2e'), 'returned', 'fixture check: the real gm_return_borrowed returned the loan');
select is((select count(*)::int from public.employees_status_audit a join public.guard_movement_reports l on l.id = pg_temp.m(51)
            where a.employee_id = pg_temp.g(1) and a.old_status = 'borrowed' and a.new_status = 'on_duty'
              and a.changed_by = 'e7e7e7e7-0000-4000-8000-0000000000a1' and a.changed_at = l.returned_at and l.returned_by = a.changed_by), 1,
  'fixture check: audit row and stamp come from the function: same instant, actor = returned_by');
select is(pg_temp.uf(pg_temp.today()), 'on_duty=0 borrowed=0 total=0', 'Return now through the real function => the flip is NOT in status_change_unfiled');
select is(pg_temp.fig(pg_temp.today(), 'movement_in'), (select v from t_e2e where k = 'in_before'), 'a loan return adds nothing to movement_in');
select is(pg_temp.fig(pg_temp.today(), 'loans_returned'), (select v from t_e2e where k = 'ret_before') + 1, 'loans_returned is one higher for the day');
select is(pg_temp.fig(pg_temp.today(), 'loans_started'), (select v from t_e2e where k = 'start_before'), 'the loan started long ago: loans_started does not move');

-- ============================================================================================================
-- 10. R3 / O21: deleting the filing admin's account changes nothing
-- ============================================================================================================
select pg_temp.reset();
select pg_temp.out_on_loan(14);
select pg_temp.loan(61, 14, null);
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"e7e7e7e7-0000-4000-8000-0000000000a2","role":"authenticated"}', true);
insert into t_r values ('r3', public.gm_return_borrowed(pg_temp.m(61)));
reset role;
select is((select reply->>'status' from t_r where k = 'r3'), 'returned', 'fixture check: admin B returned the loan');
select is(pg_temp.uf(pg_temp.today()), 'on_duty=0 borrowed=0 total=0', 'before the deletion: filed');
delete from auth.users where id = 'e7e7e7e7-0000-4000-8000-0000000000a2';
select is((select count(*)::int from auth.users where id = 'e7e7e7e7-0000-4000-8000-0000000000a2'), 0, 'fixture check: the account is gone');
select is((select returned_by::text from public.guard_movement_reports where id = pg_temp.m(61)), 'e7e7e7e7-0000-4000-8000-0000000000a2', 'the stamp keeps the dead account''s id (no foreign key, no SET NULL)');
select is(pg_temp.uf(pg_temp.today()), 'on_duty=0 borrowed=0 total=0', 'after the deletion and a recompute: the flip is STILL filed');
-- a NULL returned_by with an actor stays counted (the deleted actor, a pre-4b return)
select pg_temp.reset();
select pg_temp.flip(4, 'borrowed', 'on_duty', 'e7e7e7e7-0000-4000-8000-0000000000a2', '2026-10-04 03:00+00');
select pg_temp.loan(4, 4, '2026-10-04 03:00+00');
select is(pg_temp.uf('2026-10-04'), 'on_duty=1 borrowed=0 total=1', 'a NULL returned_by with a (deleted) actor is still counted as unfiled');
select is((select count(*)::int from pg_constraint c where c.conrelid = 'public.guard_movement_reports'::regclass and c.contype = 'f'
              and c.conkey @> array[(select attnum from pg_attribute where attrelid = 'public.guard_movement_reports'::regclass and attname = 'returned_by')]), 0,
  'guard_movement_reports.returned_by has no foreign key');

-- ============================================================================================================
-- 11. a stamp-only close, then a manual fix by another actor at a later instant: the manual flip IS counted
-- ============================================================================================================
select pg_temp.reset();
select pg_temp.loan(7, 15, '2026-10-20 03:00+00');                                                              -- the stamp-only close (cron or button): no flip written
select pg_temp.by(7, 'e7e7e7e7-0000-4000-8000-0000000000a1');
select pg_temp.flip(15, 'borrowed', 'on_duty', 'e7e7e7e7-0000-4000-8000-0000000000a2', '2026-10-20 05:00+00');   -- the admin fixes the placement by hand, two hours later
select is(pg_temp.uf('2026-10-20'), 'on_duty=1 borrowed=0 total=1', 'a manual flip after a stamp-only close is counted: the earlier stamp never hides it');

-- ============================================================================================================
-- 12. KNOWN LIMITATION (P3): same actor, same transaction, a manual flip and a stamp-only return share instant and actor
-- ============================================================================================================
select pg_temp.reset();
select pg_temp.flip(16, 'borrowed', 'on_duty', 'e7e7e7e7-0000-4000-8000-0000000000a1', '2026-10-21 03:00+00');   -- the manual status flip ...
select pg_temp.loan(8, 16, '2026-10-21 03:00+00');                                                              -- ... and a stamp-only return of a loan, one transaction
select pg_temp.by(8, 'e7e7e7e7-0000-4000-8000-0000000000a1');
select is(pg_temp.uf('2026-10-21'), 'on_duty=1 borrowed=0 total=1', 'FIXED (was the known limitation): a manual flip and a stamp-only return of the same actor in one transaction => the flip is COUNTED (no link)');

select * from finish();
rollback;
