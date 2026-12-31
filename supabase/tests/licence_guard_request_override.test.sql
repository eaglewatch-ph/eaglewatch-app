-- Proof for the request override and the nightly paths of the expired-licence duty block (migration 20261227100100_licence_posting_wired_paths.sql,
-- plan docs/superpowers/plans/2026-11-17-licence-duty-block.md Task 3), executed as the REAL session roles, mode `enforce`. Run by `supabase test db`.
--
--   1. the override lives in an owner-only table: no session role can write it; only the approval transaction can set it (42501 otherwise)
--   2. materialize_one_request: honoured only for the request's own employee and destination, only for the licence as it stood, only once
--   3. cancel / un-approve remove the row (the clearing trigger), re-approval without a reason leaves none
--   4. cron_materialize_due_requests: a blocked guard on a day-off is not auto-returned, never aborts the run, is reported until the route
--      confirms delivery (guard_request_licence_hold_mark_notified), then no more
--   5. (migration 20261230200000_licence_block_retry.sql, #2526) a refused transfer / day-off return keeps retrying after its window and posts once the
--      licence is renewed; the licence notice and the store-closed notice no longer suppress each other; the holds table and the mark RPC are server-only
--   6. (migration 20261231200000_back_to_back_day_off_return.sql, #2535, mode `report`) a day-off that starts while an older one of the same type is still
--      inside its return window is not ended by the older request's auto-return; one request per guard returns; the return of the newer request is
--      returned in enforce mode with an expired licence on the strength of the older request's ledger row (#2579), and a newer request past its window cannot strand a held older return
--   7. (migration 20270106110000_dayoff_return_posting_provenance.sql, #2579 / #2558, mode `enforce`, licence expired) the borrow is allowed only on a provable posting
--      (guard_request_postings): every way to fake, repair or outlive that proof is denied WITH a return hold and a blocked_licence_return event; the invalidation trigger;
--      the three cases that stay held on purpose; the real RPCs as every principal; a catch-up in one cron call writes no false ledger row
--   9. (migration 20270113100200_dayoff_return_mixed_type_chain.sql, #2648 cases 1 and 3a/3b, `enforce`, licence expired) K2, the two-step inverse of a mixed-type chain: written in ONE
--      transaction its ledger row is 'deferred' (no hold, no event, a same_txn retry row); every predicate on its own is denied with hold + notice; the public undo issuer's label never picks the mode
--
--  10. (migration 20270117100500_dayoff_return_status_change_record.sql, #2648 case 2 and 3c, `enforce`, licence expired) the owner-only status-change record (trust stamp, witnessed source, pin, tombstones) and K3:
--      a day-off reached by a movement or HR, then a request B, is returned for a Deployment editor or the system and held for everything else; the owner-only privileges; the catalog sets
--  11. (migration 20270117100800_undo_swap_keeps_dayoff.sql, #2795) undoing a swap hands the guard back to a still-approved consecutive day-off that covers today
--  12. (migration 20270124100000_newer_swap_keeps_status.sql, #2964) undoing an older swap or consecutive day-off leaves the status of a newer swap that still runs today, with or without a consecutive request
--  13. (same migration, #3115) the movement a request made is recorded when the request materializes it: an undo or cancel that keeps the movement no longer makes it a standalone swap
--  14. (migration 20270126100000_undo_leave_transfer_keeps_newer.sql, #3116 / #3124) undoing a vacation, a swap / consecutive day-off or a transfer keeps the status of the LATEST request that still holds today and the store a newer transfer set
--  15. (migration 20270129100000_undo_keeps_movement_holders.sql, #3291 / #3304 / #3211) the same undo also keeps what a LATER Movements-page entry or recorded status write holds: a later leave / loan / Assignment Order entry, any status no request writes
--  16. (same migration, #3291 E3) a leave nothing ever backed (a roster-written status) is restored by a revert, not ended, unless a return to duty was recorded after the reverted movement was applied
--      (R10: backers count only inside the leave period the snapshot captured; a return to duty counts by the guard's write order, not the transaction-start time)
--
-- Synthetic fixtures only (.invalid addresses, fixed UUIDs); everything rolls back.
begin;
-- #2900 PR 3 file B made the movement core owner-only: this test drives the core's own behaviour through an owner-run shim (a pg_temp function owned by the test runner), the way the DEFINER entry points reach it.
create function pg_temp.core_ct(p jsonb) returns jsonb language sql security definer as $shim$ select public.gm_commit_transition(p) $shim$;
create function pg_temp.core_cr(p jsonb) returns jsonb language sql security definer as $shim$ select public.gm_commit_revert_checked(p) $shim$;
create function pg_temp.core_au(a uuid, b text, c jsonb) returns integer language sql security definer as $shim$ select public.gm_apply_update(a, b, c) $shim$;
create extension if not exists pgtap with schema extensions;
select plan(703);

insert into auth.users (id, email, aud, role) values
  ('a8a8a8a8-0000-4000-8000-0000000000a1', 'pgtap-lgr-editor@pgtap.invalid',     'authenticated', 'authenticated'),
  ('a8a8a8a8-0000-4000-8000-0000000000a2', 'pgtap-lgr-restricted@pgtap.invalid', 'authenticated', 'authenticated'),
  ('a8a8a8a8-0000-4000-8000-0000000000a3', 'pgtap-lgr-supervisor@pgtap.invalid', 'authenticated', 'authenticated'),
  ('a8a8a8a8-0000-4000-8000-0000000000a4', 'pgtap-lgr-inactive@pgtap.invalid',   'authenticated', 'authenticated'),
  ('a8a8a8a8-0000-4000-8000-0000000000a5', 'pgtap-lgr-classified-editor@pgtap.invalid', 'authenticated', 'authenticated');
update public.profiles set roles = array['admin', 'super_admin'], status = 'active' where id = 'a8a8a8a8-0000-4000-8000-0000000000a1';
update public.profiles set roles = array['admin'], admin_classifications = array['hr'], status = 'active' where id = 'a8a8a8a8-0000-4000-8000-0000000000a2';
update public.profiles set roles = array['supervisor'], status = 'active' where id = 'a8a8a8a8-0000-4000-8000-0000000000a3';
update public.profiles set roles = array['admin', 'super_admin'], status = 'inactive' where id = 'a8a8a8a8-0000-4000-8000-0000000000a4';
-- a5: an ORDINARY classified Deployment editor (#2647): one classification (hr) is restricted from Deployment write, the other (operations) is not, and "any allowing classification wins"
update public.profiles set roles = array['admin'], admin_classifications = array['hr', 'operations'], status = 'active' where id = 'a8a8a8a8-0000-4000-8000-0000000000a5';
insert into public.admin_section_restrictions (classification, section_key, restricted_action) values ('hr', 'deployment', 'write');
insert into public.clients (id, name) values ('c8c8c8c8-0000-4000-8000-000000000001', 'pgTAP LGR Client');
insert into public.detachments (id, name, area, city, client_id, start_date) values
  ('d8d8d8d8-0000-4000-8000-000000000001', 'pgTAP LGR D1', 'NCR', 'Pgtap City', 'c8c8c8c8-0000-4000-8000-000000000001', '2025-01-01'),
  ('d8d8d8d8-0000-4000-8000-000000000002', 'pgTAP LGR D2', 'NCR', 'Pgtap City', 'c8c8c8c8-0000-4000-8000-000000000001', '2025-01-01'),
  ('d8d8d8d8-0000-4000-8000-000000000003', 'pgTAP LGR D3', 'NCR', 'Pgtap City', 'c8c8c8c8-0000-4000-8000-000000000001', '2025-01-01');

create function pg_temp.g(n int) returns uuid language sql immutable as $f$ select ('e8e8e8e8-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid $f$;
create function pg_temp.q(n int) returns uuid language sql immutable as $f$ select ('f8f8f8f8-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid $f$;
create function pg_temp.d(n int) returns date language sql stable as $f$ select public.licence_posting_today() + n $f$;
-- a guard on duty at D1 whose licence date is then set to p_exp (enforce refuses to create a blocked person on duty directly)
create function pg_temp.mk(n int, p_status text, p_exp date) returns void language plpgsql as $f$
begin
  insert into public.employees (id, employee_type, status, detachment_id, license_expiry_date) values (pg_temp.g(n), 'guard', p_status, 'd8d8d8d8-0000-4000-8000-000000000001', pg_temp.d(100));
  update public.employees set license_expiry_date = p_exp where id = pg_temp.g(n);
end $f$;
-- a pending transfer request D1 -> (D2 on approval) for guard n
create function pg_temp.mkq(n int, p_type text default 'transfer') returns void language plpgsql as $f$
begin
  insert into public.guard_requests (id, request_type, status, subject_guard_id, filing_supervisor_id, detachment_id, start_date, end_date, date_submitted)
  values (pg_temp.q(n), p_type, 'pending', pg_temp.g(n), 'a8a8a8a8-0000-4000-8000-0000000000a3', 'd8d8d8d8-0000-4000-8000-000000000001',
          pg_temp.d(0), case when p_type = 'transfer' then null else pg_temp.d(0) end, pg_temp.d(-3));
end $f$;
-- the approval call, as the signed-in caller; a raise becomes its SQLSTATE
create function pg_temp.approve(n int, p_reason text default null) returns text language plpgsql as $f$
declare v_upd jsonb := jsonb_build_object('status', 'approved', 'approved_at', now(), 'approved_by', auth.uid(), 'admin_assigned_detachment_id', 'd8d8d8d8-0000-4000-8000-000000000002');
begin
  if p_reason is not null then v_upd := v_upd || jsonb_build_object('licence_override_reason', p_reason); end if;
  return (public.guard_request_transition(pg_temp.q(n), 'pending', v_upd, jsonb_build_object('actor_role', 'admin', 'reason', null),
            (select jsonb_build_object('start_date', r.start_date, 'end_date', r.end_date, 'reason', r.reason) from public.guard_requests r where r.id = pg_temp.q(n)), null)) ->> 'status';
exception when others then return sqlstate;
end $f$;
create function pg_temp.ev(p_emp uuid, p_outcome text) returns int language sql as $f$ select count(*)::int from public.licence_posting_events where employee_id = p_emp and outcome = p_outcome $f$;
create function pg_temp.as_user(p_uid text) returns void language plpgsql as $f$
begin perform set_config('request.jwt.claims', json_build_object('sub', p_uid, 'role', 'authenticated')::text, true); end $f$;
create temp table t_k(k text primary key, v text);
grant all on t_k to authenticated, service_role;

update public.licence_posting_settings set mode = 'enforce' where id;

-- ======================================================================================================================
-- 1. who can set an override
-- ======================================================================================================================
select pg_temp.mk(1, 'on_duty', null);          -- on duty at D1, no licence date
select pg_temp.mkq(1);
select pg_temp.as_user('a8a8a8a8-0000-4000-8000-0000000000a2');
set local role authenticated;
insert into t_k values ('restricted', pg_temp.approve(1, 'trying to sneak one in'));
reset role;
select is((select v from t_k where k = 'restricted'), '42501', 'a Deployment-restricted admin approving WITH a reason raises 42501 (approval without atomic validation)');
select is((select status from public.guard_requests where id = pg_temp.q(1)), 'pending', 'and the request stays pending (the whole approval rolled back)');
set local role authenticated;
select throws_ok($$insert into public.guard_request_licence_overrides (request_id, employee_id, target_detachment_id, reason, actor_id) values (pg_temp.q(1), pg_temp.g(1), 'd8d8d8d8-0000-4000-8000-000000000002', 'x', 'a8a8a8a8-0000-4000-8000-0000000000a2')$$, '42501', null, 'the override table: INSERT denied for a session role');
select throws_ok($$update public.guard_request_licence_overrides set reason = 'y'$$, '42501', null, 'the override table: UPDATE denied');
select throws_ok($$delete from public.guard_request_licence_overrides$$, '42501', null, 'the override table: DELETE denied');
reset role;
-- the editor's approval stores the row
select pg_temp.as_user('a8a8a8a8-0000-4000-8000-0000000000a1');
set local role authenticated;
insert into t_k values ('editor', pg_temp.approve(1, '  covering a closed post  '));
reset role;
select is((select v from t_k where k = 'editor'), 'ok', 'a Deployment editor approves with a reason');
select is((select reason || '|' || employee_id::text || '|' || target_detachment_id::text || '|' || actor_id::text from public.guard_request_licence_overrides where request_id = pg_temp.q(1)),
  'covering a closed post|' || pg_temp.g(1)::text || '|d8d8d8d8-0000-4000-8000-000000000002|a8a8a8a8-0000-4000-8000-0000000000a1', 'the row carries the trimmed reason, employee, destination and the editor as actor');
select is((select licence_expiry_date is null and used_at is null from public.guard_request_licence_overrides where request_id = pg_temp.q(1)), true, 'the snapshot of a NULL licence date is stored as NULL, unused');
-- direct calls of the setter: every unentitled caller raises 42501 whatever the reason, and the row is unchanged
select pg_temp.as_user('a8a8a8a8-0000-4000-8000-0000000000a2');
set local role authenticated;
select throws_ok($$select public.licence_request_override_set(pg_temp.q(1), 'a valid reason')$$, '42501', null, 'direct setter: a restricted admin with a valid reason is refused');
select throws_ok($$select public.licence_request_override_set(pg_temp.q(1), '')$$, '42501', null, 'direct setter: and with an empty reason (42501, not a no-op)');
select throws_ok($$select public.licence_request_override_set(pg_temp.q(1), null)$$, '42501', null, 'direct setter: and with a NULL reason (an override cannot be erased)');
reset role;
select pg_temp.as_user('a8a8a8a8-0000-4000-8000-0000000000a3');
set local role authenticated;
select throws_ok($$select public.licence_request_override_set(pg_temp.q(1), 'a valid reason')$$, '42501', null, 'direct setter: a supervisor is refused');
reset role;
select pg_temp.as_user('a8a8a8a8-0000-4000-8000-0000000000a4');
set local role authenticated;
select throws_ok($$select public.licence_request_override_set(pg_temp.q(1), 'a valid reason')$$, '42501', null, 'direct setter: an inactive admin is refused');
reset role;
select is((select reason from public.guard_request_licence_overrides where request_id = pg_temp.q(1)), 'covering a closed post', 'the stored override is unchanged after every denied call');
update public.guard_requests set approved_at = now() - interval '1 day' where id = pg_temp.q(1);
select pg_temp.as_user('a8a8a8a8-0000-4000-8000-0000000000a1');
set local role authenticated;
select throws_ok($$select public.licence_request_override_set(pg_temp.q(1), 'stamping after the fact')$$, '42501', null, 'direct setter: even the editor cannot stamp a request approved in an EARLIER transaction');
reset role;
update public.guard_requests set approved_at = now() where id = pg_temp.q(1);
select is(has_function_privilege('authenticated', 'public.licence_request_override_clear()', 'EXECUTE') or has_function_privilege('service_role', 'public.licence_request_override_clear()', 'EXECUTE'), false, 'there is no callable clear');

-- ======================================================================================================================
-- 2. materialize_one_request
-- ======================================================================================================================
select is(public.materialize_one_request(pg_temp.q(1), 'cron') is not null, true, 'materialize: the right employee and store, with the override, succeeds in enforce');
select is((select status || '@' || detachment_id::text from public.employees where id = pg_temp.g(1)), 'on_duty@d8d8d8d8-0000-4000-8000-000000000002', 'materialize: the guard is posted to the destination');
select is((select used_at is not null from public.guard_request_licence_overrides where request_id = pg_temp.q(1)), true, 'materialize: the override is stamped used in the same transaction');
select is((select actor_id::text || '|' || reason from public.licence_posting_events where employee_id = pg_temp.g(1) and outcome = 'overridden'), 'a8a8a8a8-0000-4000-8000-0000000000a1|covering a closed post', 'materialize: the overridden event names the EDITOR and the reason, not the nightly run (NULL)');
-- replay: the link is reset by an admin, HR takes the guard off duty, the request is materialized again
update public.guard_requests set materialized_movement_id = null where id = pg_temp.q(1);
update public.employees set status = 'reserve', detachment_id = null where id = pg_temp.g(1);
select throws_ok($$select public.materialize_one_request(pg_temp.q(1), 'cron')$$, 'EWL01', null, 'replay: a spent override cannot be reused after the link is reset (EWL01)');
select is((select status from public.employees where id = pg_temp.g(1)), 'reserve', 'replay: the guard stays off duty');
-- no override at all
select pg_temp.mk(2, 'on_duty', pg_temp.d(-5));
select pg_temp.mkq(2);
update public.guard_requests set status = 'approved', approved_at = now(), approved_by = 'a8a8a8a8-0000-4000-8000-0000000000a1', admin_assigned_detachment_id = 'd8d8d8d8-0000-4000-8000-000000000002' where id = pg_temp.q(2);
select throws_ok($$select public.materialize_one_request(pg_temp.q(2), 'cron')$$, 'EWL01', 'Licence expired on ' || to_char(pg_temp.d(-5), 'FMDD Mon YYYY'), 'materialize: no override raises EWL01 with the fixed message');
select is((select status from public.guard_requests where id = pg_temp.q(2)), 'approved', 'materialize: the request stays approved (retried tomorrow)');
-- an override cannot move to another employee (both licence generations NULL)
select pg_temp.mk(3, 'on_duty', null);
select pg_temp.mk(4, 'on_duty', null);
select pg_temp.mkq(3);
select pg_temp.as_user('a8a8a8a8-0000-4000-8000-0000000000a1');
set local role authenticated;
insert into t_k values ('editor3', pg_temp.approve(3, 'moving on'));
reset role;
update public.guard_requests set subject_guard_id = pg_temp.g(4) where id = pg_temp.q(3);
select throws_ok($$select public.materialize_one_request(pg_temp.q(3), 'cron')$$, 'EWL01', null, 'R3: an override cannot be moved to another employee by re-pointing the request (NULL generations make nobody interchangeable)');
update public.guard_requests set subject_guard_id = pg_temp.g(3), admin_assigned_detachment_id = 'd8d8d8d8-0000-4000-8000-000000000003' where id = pg_temp.q(3);
select throws_ok($$select public.materialize_one_request(pg_temp.q(3), 'cron')$$, 'EWL01', null, 'R3: nor to another store');
update public.guard_requests set admin_assigned_detachment_id = 'd8d8d8d8-0000-4000-8000-000000000002' where id = pg_temp.q(3);
update public.employees set license_expiry_date = pg_temp.d(-9) where id = pg_temp.g(3);
select throws_ok($$select public.materialize_one_request(pg_temp.q(3), 'cron')$$, 'EWL01', null, 'a date entered after the override stops it (NULL snapshot is not equal to a date)');
update public.employees set license_expiry_date = null where id = pg_temp.g(3);
select is(public.materialize_one_request(pg_temp.q(3), 'cron') is not null, true, 'the unchanged request still materializes (control)');

-- ======================================================================================================================
-- 3. cancel / un-approve clear the row; re-approval without a reason leaves none
-- ======================================================================================================================
select pg_temp.mk(5, 'on_duty', null);
select pg_temp.mkq(5);
select pg_temp.as_user('a8a8a8a8-0000-4000-8000-0000000000a1');
set local role authenticated;
insert into t_k values ('editor5', pg_temp.approve(5, 'for now'));
reset role;
select is((select count(*)::int from public.guard_request_licence_overrides where request_id = pg_temp.q(5)), 1, 'cancel test: the override exists');
update public.guard_requests set status = 'pending', approved_at = null, approved_by = null where id = pg_temp.q(5);
select is((select count(*)::int from public.guard_request_licence_overrides where request_id = pg_temp.q(5)), 0, 'un-approve removes the row (the trigger follows the status; a stale override cannot survive)');
select pg_temp.as_user('a8a8a8a8-0000-4000-8000-0000000000a1');
set local role authenticated;
insert into t_k values ('editor5b', pg_temp.approve(5));
reset role;
select is((select v from t_k where k = 'editor5b'), 'ok', 're-approval without a reason succeeds');
select is((select count(*)::int from public.guard_request_licence_overrides where request_id = pg_temp.q(5)), 0, 're-approval without a reason leaves no row (no stale override honoured)');

-- ======================================================================================================================
-- 4. the nightly run: a blocked auto-return is reported once and never aborts the run
-- ======================================================================================================================
select pg_temp.mk(6, 'swap_day_off', pg_temp.d(-5));      -- blocked, no ledger row
select pg_temp.mk(7, 'swap_day_off', pg_temp.d(100));     -- valid
insert into public.guard_requests (id, request_type, status, subject_guard_id, filing_supervisor_id, detachment_id, start_date, end_date, date_submitted, approved_by, approved_at, materialized_movement_id)
select pg_temp.q(n), 'swap_day_off', 'approved', pg_temp.g(n), 'a8a8a8a8-0000-4000-8000-0000000000a3', 'd8d8d8d8-0000-4000-8000-000000000001', pg_temp.d(-2), pg_temp.d(-2), pg_temp.d(-6),
       'a8a8a8a8-0000-4000-8000-0000000000a1', now(), null
  from (values (6), (7)) v(n);
create temp table t_run1 as select * from public.cron_materialize_due_requests(false);
select is((select count(*)::int from t_run1 where out_event = 'blocked_licence_return' and out_request_id = pg_temp.q(6)), 1, 'cron: the blocked guard is reported once as blocked_licence_return');
select is((select status from public.employees where id = pg_temp.g(6)), 'swap_day_off', 'cron: the blocked guard stays on the day-off');
select is((select status from public.employees where id = pg_temp.g(7)), 'on_duty', 'cron: the valid guard of the same run IS returned (one guard never aborts the run)');
create temp table t_run2 as select * from public.cron_materialize_due_requests(false);
select is((select count(*)::int from t_run2 where out_event = 'blocked_licence_return' and out_request_id = pg_temp.q(6)), 1, 'cron: a second run returns the event again until the route confirms delivery (a failed fan-out is retried, not lost)');
select is((select count(*)::int from public.guard_request_audit where request_id = pg_temp.q(6) and reason = 'materialization blocked: licence expired (return from day off)'), 1, 'cron: still exactly one audit row (the history row is written once)');
select is((select count(*)::int from t_run2 where out_event = 'blocked_licence' and out_request_id = pg_temp.q(2)), 1, 'cron: a refused transfer is re-reported on the second run too (blocked_licence)');
select is(public.guard_request_licence_hold_mark_notified(array[pg_temp.q(6), pg_temp.q(2)]), 2, 'mark_notified stamps the two holds');
create temp table t_run3 as select * from public.cron_materialize_due_requests(false);
select is((select count(*)::int from t_run3 where out_event in ('blocked_licence', 'blocked_licence_return') and out_request_id in (pg_temp.q(6), pg_temp.q(2))), 0, 'cron: once marked delivered neither licence event is returned again');

-- ======================================================================================================================
-- 5. #2526: a refused request keeps retrying past its window; the two block notices are independent; server-only objects
-- ======================================================================================================================
create function pg_temp.mka(n int, p_type text, p_start int, p_det text) returns void language plpgsql as $f$
begin
  insert into public.guard_requests (id, request_type, status, subject_guard_id, filing_supervisor_id, detachment_id, admin_assigned_detachment_id, start_date, end_date, date_submitted, approved_by, approved_at)
  values (pg_temp.q(n), p_type, 'approved', pg_temp.g(n), 'a8a8a8a8-0000-4000-8000-0000000000a3', 'd8d8d8d8-0000-4000-8000-000000000001',
          case when p_type = 'transfer' then p_det::uuid end, pg_temp.d(p_start), case when p_type = 'transfer' then null else pg_temp.d(p_start) end, pg_temp.d(p_start - 3),
          'a8a8a8a8-0000-4000-8000-0000000000a1', now());
end $f$;

-- (1) a transfer refused inside the 3-day window is still selected, and posts after the licence is renewed, once start_date is 5 days back
select pg_temp.mk(10, 'on_duty', pg_temp.d(-5));
select pg_temp.mka(10, 'transfer', -2, 'd8d8d8d8-0000-4000-8000-000000000002');
create temp table t_a1 as select * from public.cron_materialize_due_requests(false);
select is((select count(*)::int from t_a1 where out_event = 'blocked_licence' and out_request_id = pg_temp.q(10)), 1, 'transfer: refused (EWL01) and reported');
select is((select count(*)::int from public.guard_request_materialize_deferrals where request_id = pg_temp.q(10)), 0, 'transfer: NO deferral row for a licence refusal (the stuck sweep counts deferral nights as a busy record)');
select is((select kind from public.guard_request_licence_holds where request_id = pg_temp.q(10)), 'materialize', 'transfer: a materialize hold keeps it selectable instead');
create temp table t_sw as select * from public.guard_request_stuck_sweep(1);
select is((select count(*)::int from public.guard_request_stuck_transfers where request_id = pg_temp.q(10)), 0, 'transfer: the stuck sweep does not count a licence-refused night (fails if EWL01 writes a deferral row: a false "record was busy" notice after 7 nights)');
select is((select count(*)::int from public.guard_request_audit where request_id = pg_temp.q(10) and reason like 'materialization deferred:%'), 0, 'transfer: no informational "deferred" row for a licence refusal');
update public.guard_requests set start_date = pg_temp.d(-5) where id = pg_temp.q(10);
create temp table t_a2 as select * from public.cron_materialize_due_requests(false);
select is((select count(*)::int from t_a2 where out_event = 'blocked_licence' and out_request_id = pg_temp.q(10)), 1, 'transfer: start_date 5 days back (outside the window) is selected again and re-reported (fails on main: never selected)');
select is(public.guard_request_licence_hold_mark_notified(array[pg_temp.q(10)]), 1, 'transfer: the route marks it delivered');
update public.employees set license_expiry_date = pg_temp.d(100) where id = pg_temp.g(10);
create temp table t_a3 as select * from public.cron_materialize_due_requests(false);
select is((select count(*)::int from t_a3 where out_event = 'materialized' and out_request_id = pg_temp.q(10)), 1, 'transfer: after the licence is renewed it materializes (fails on main: the request just sits approved)');
select is((select detachment_id::text from public.employees where id = pg_temp.g(10)), 'd8d8d8d8-0000-4000-8000-000000000002', 'transfer: the guard is posted to the destination');
create temp table t_a4 as select * from public.cron_materialize_due_requests(false);
select is((select count(*)::int from public.guard_request_licence_holds where request_id = pg_temp.q(10)), 0, 'transfer: the hold is cleaned up once the request is materialized');

-- (2) a swap day-off return refused inside its window is retried after the window and returns once the licence is renewed
select pg_temp.mk(11, 'swap_day_off', pg_temp.d(-5));
select pg_temp.mka(11, 'swap_day_off', -2, null);
create temp table t_b1 as select * from public.cron_materialize_due_requests(false);
select is((select count(*)::int from t_b1 where out_event = 'blocked_licence_return' and out_request_id = pg_temp.q(11)), 1, 'return: refused inside the window and reported');
select is((select kind from public.guard_request_licence_holds where request_id = pg_temp.q(11)), 'return', 'return: a return hold remembers it');
update public.guard_requests set start_date = pg_temp.d(-6), end_date = pg_temp.d(-6) where id = pg_temp.q(11);
create temp table t_b2 as select * from public.cron_materialize_due_requests(false);
select is((select count(*)::int from t_b2 where out_event = 'blocked_licence_return' and out_request_id = pg_temp.q(11)), 1, 'return: 6 days back (outside the 4-day window) it is still retried and re-reported (fails on main)');
select is(public.guard_request_licence_hold_mark_notified(array[pg_temp.q(11)]), 1, 'return: marked delivered');
update public.employees set license_expiry_date = pg_temp.d(100) where id = pg_temp.g(11);
create temp table t_b3 as select * from public.cron_materialize_due_requests(false);
select is((select count(*)::int from t_b3 where out_event = 'auto_returned' and out_request_id = pg_temp.q(11)), 1, 'return: after renewal it is returned outside its window (fails on main)');
select is((select status from public.employees where id = pg_temp.g(11)), 'on_duty', 'return: the guard is back on duty');
select is((select count(*)::int from public.guard_request_licence_holds where request_id = pg_temp.q(11)), 0, 'return: the return hold is deleted after the successful return');

-- (2b) an old held return must not end a NEWER leave of the same type early (two swap day-offs back to back)
select pg_temp.mk(14, 'swap_day_off', pg_temp.d(-5));
select pg_temp.mka(14, 'swap_day_off', -2, null);
create temp table t_d1 as select * from public.cron_materialize_due_requests(false);
select is((select count(*)::int from t_d1 where out_event = 'blocked_licence_return' and out_request_id = pg_temp.q(14)), 1, 'back to back: the first leave''s return is refused and held');
update public.guard_requests set start_date = pg_temp.d(-6), end_date = pg_temp.d(-6) where id = pg_temp.q(14);
update public.employees set license_expiry_date = pg_temp.d(100) where id = pg_temp.g(14);
insert into public.guard_requests (id, request_type, status, subject_guard_id, filing_supervisor_id, detachment_id, start_date, end_date, date_submitted, approved_by, approved_at)
  values (pg_temp.q(24), 'swap_day_off', 'approved', pg_temp.g(14), 'a8a8a8a8-0000-4000-8000-0000000000a3', 'd8d8d8d8-0000-4000-8000-000000000001', pg_temp.d(0), pg_temp.d(0), pg_temp.d(-3), 'a8a8a8a8-0000-4000-8000-0000000000a1', now());
create temp table t_d2 as select * from public.cron_materialize_due_requests(false);
select is((select count(*)::int from t_d2 where out_event = 'materialized' and out_request_id = pg_temp.q(24)), 1, 'back to back: the second leave materializes today');
select is((select count(*)::int from t_d2 where out_event = 'auto_returned' and out_request_id = pg_temp.q(14)), 0, 'back to back: the old held return is skipped (fails on the unfixed hold arm)');
select is((select status from public.employees where id = pg_temp.g(14)), 'swap_day_off', 'back to back: the guard stays on the second leave, not on duty on its first day');

-- (3) the licence notice and the store-closed notice are independent
select pg_temp.mk(12, 'on_duty', pg_temp.d(-5));
select pg_temp.mka(12, 'transfer', -1, 'd8d8d8d8-0000-4000-8000-000000000002');
insert into public.guard_request_audit (request_id, from_status, to_status, actor_id, actor_role, reason)
  values (pg_temp.q(12), 'approved', 'approved', null, 'cron', 'materialization blocked: target store closed (an old closure, 2026-10-31)');
create temp table t_c1 as select * from public.cron_materialize_due_requests(true);
select is((select count(*)::int from t_c1 where out_event = 'blocked_licence' and out_request_id = pg_temp.q(12)), 1, 'a request that already has a store-closed breadcrumb still gets its licence notice (fails on main)');
select pg_temp.mk(13, 'on_duty', pg_temp.d(-5));
select pg_temp.mka(13, 'transfer', -1, 'd8d8d8d8-0000-4000-8000-000000000003');
create temp table t_c2 as select * from public.cron_materialize_due_requests(true);
select is((select count(*)::int from t_c2 where out_event = 'blocked_licence' and out_request_id = pg_temp.q(13)), 1, 'store open: the request gets its licence notice');
update public.detachments set status = 'terminated', end_date = '2026-10-31' where id = 'd8d8d8d8-0000-4000-8000-000000000003';
create temp table t_c3 as select * from public.cron_materialize_due_requests(true);
select is((select count(*)::int from t_c3 where out_event = 'blocked_store_closed' and out_request_id = pg_temp.q(13)), 1, 'then the store closes: the same request still gets its store-closed notice (fails on main)');
select is((select count(*)::int from public.guard_request_audit where request_id = pg_temp.q(13) and reason like 'materialization blocked: licence%')
        + (select count(*)::int from public.guard_request_audit where request_id = pg_temp.q(13) and reason like 'materialization blocked: target store closed%') * 10, 11, 'and it carries one licence and one store-closed breadcrumb');

-- (4) allow + deny: the holds table and the mark RPC are server-only
select is(has_function_privilege('anon', 'public.guard_request_licence_hold_mark_notified(uuid[])', 'EXECUTE'), false, 'deny: anon cannot EXECUTE mark_notified');
select is(has_function_privilege('authenticated', 'public.guard_request_licence_hold_mark_notified(uuid[])', 'EXECUTE'), false, 'deny: authenticated cannot EXECUTE mark_notified');
select is(has_function_privilege('service_role', 'public.guard_request_licence_hold_mark_notified(uuid[])', 'EXECUTE'), true, 'allow: service_role can EXECUTE mark_notified');
set local role authenticated;
select throws_ok($$select public.guard_request_licence_hold_mark_notified(array[pg_temp.q(13)])$$, '42501', null, 'deny: authenticated calling mark_notified is refused');
select throws_ok($$select * from public.guard_request_licence_holds$$, '42501', null, 'deny: authenticated cannot SELECT the holds table');
select throws_ok($$insert into public.guard_request_licence_holds (request_id, kind) values (pg_temp.q(13), 'return')$$, '42501', null, 'deny: authenticated cannot INSERT into the holds table');
reset role;
set local role anon;
select throws_ok($$select * from public.guard_request_licence_holds$$, '42501', null, 'deny: anon cannot SELECT the holds table');
select throws_ok($$select public.guard_request_licence_hold_mark_notified(array[pg_temp.q(13)])$$, '42501', null, 'deny: anon calling mark_notified is refused');
reset role;
set local role service_role;
select is(public.guard_request_licence_hold_mark_notified(array[pg_temp.q(13)]), 1, 'allow: service_role calls mark_notified through the RPC');
reset role;

-- ======================================================================================================================
-- 6. #2535 (mode report, the default: the bug does not depend on the licence block): back-to-back day-offs
-- ======================================================================================================================
update public.licence_posting_settings set mode = 'report' where id;
-- an approved day-off request q(p_rq) for guard g(p_gd), posted through the real materialize path so the guard carries the status and the request the movement link
create function pg_temp.mkdo(p_rq int, p_gd int, p_type text, p_start int) returns void language plpgsql as $f$
begin
  insert into public.guard_requests (id, request_type, status, subject_guard_id, filing_supervisor_id, detachment_id, start_date, end_date, date_submitted, approved_by, approved_at)
  values (pg_temp.q(p_rq), p_type, 'approved', pg_temp.g(p_gd), 'a8a8a8a8-0000-4000-8000-0000000000a3', 'd8d8d8d8-0000-4000-8000-000000000001', pg_temp.d(p_start), pg_temp.d(p_start), pg_temp.d(p_start - 3),
          'a8a8a8a8-0000-4000-8000-0000000000a1', now());
  perform public.materialize_one_request(pg_temp.q(p_rq), 'cron');
end $f$;
select pg_temp.mk(40, 'on_duty', pg_temp.d(100));   -- swap day-off, back to back: the older one started 2 days ago (inside its 4-day window)
select pg_temp.mkdo(40, 40, 'swap_day_off', -2);
select pg_temp.mkdo(41, 40, 'swap_day_off', 0);
select pg_temp.mk(42, 'on_duty', pg_temp.d(100));   -- consecutive day-off, back to back: the older one started 3 days ago (inside its 5-day window)
select pg_temp.mkdo(42, 42, 'consecutive_day_off', -3);
select pg_temp.mkdo(43, 42, 'consecutive_day_off', 0);
select pg_temp.mk(44, 'on_duty', pg_temp.d(100));   -- both returns due the same night: the older started 3 days ago, the newer yesterday
select pg_temp.mkdo(44, 44, 'swap_day_off', -3);
select pg_temp.mkdo(45, 44, 'swap_day_off', -1);
select pg_temp.mk(46, 'on_duty', pg_temp.d(100));   -- an ordinary single day-off inside its window
select pg_temp.mkdo(46, 46, 'swap_day_off', -2);
select is((select status from public.employees where id = pg_temp.g(40)), 'swap_day_off', 'back to back setup: the guard is on the swap day-off');
create temp table t_e1 as select * from public.cron_materialize_due_requests(false);
select is((select status from public.employees where id = pg_temp.g(40)), 'swap_day_off', 'swap back to back: the guard is still on day-off on the first day of the newer one (fails on the unfixed window arm: the older request returned him)');
select is((select count(*)::int from t_e1 where out_event = 'auto_returned' and out_request_id in (pg_temp.q(40), pg_temp.q(41))), 0, 'swap back to back: no auto_returned for either request');
select is((select status from public.employees where id = pg_temp.g(42)), 'consecutive_day_off', 'consecutive back to back: the guard is still on day-off on the first day of the newer one (fails on the unfixed window arm)');
select is((select count(*)::int from t_e1 where out_event = 'auto_returned' and out_request_id in (pg_temp.q(42), pg_temp.q(43))), 0, 'consecutive back to back: no auto_returned for either request');
select is((select count(*)::int from t_e1 where out_event = 'auto_returned' and out_request_id = pg_temp.q(44)), 0, 'both due the same night: the older request is not returned (fails on the unfixed code: both requests return, two auto_returned events)');
select is((select count(*)::int from t_e1 where out_event = 'auto_returned' and out_request_id = pg_temp.q(45)), 1, 'both due the same night: exactly one auto_returned, for the newer request');
select is((select status from public.employees where id = pg_temp.g(44)), 'on_duty', 'both due the same night: the guard is back on duty');
select is((select count(*)::int from t_e1 where out_event = 'auto_returned' and out_request_id = pg_temp.q(46)), 1, 'single swap day-off in its window still returns normally (regression guard)');

-- (enforce, allow; #2579) the newer request B was posted onto an unchanged status, so the live ledger row still belongs to the OLDER request A. B's return borrows
-- A's row, because guard_request_postings proves B was posted onto exactly that row (section 7 holds every deny case): an expired licence no longer keeps him on day-off.
update public.licence_posting_settings set mode = 'enforce' where id;
select pg_temp.mk(50, 'on_duty', pg_temp.d(100));
select pg_temp.mkdo(50, 50, 'swap_day_off', -3);
select pg_temp.mkdo(51, 50, 'swap_day_off', -1);
update public.employees set license_expiry_date = pg_temp.d(-5) where id = pg_temp.g(50);
create temp table t_e2 as select * from public.cron_materialize_due_requests(false);
update public.licence_posting_settings set mode = 'report' where id;
select is((select count(*)::int from t_e2 where out_event = 'auto_returned' and out_request_id = pg_temp.q(51)), 1, 'enforce, back to back, licence expired (#2579): the newer request returns the guard (fails on the own-id check: EWL01, a return hold, a person must return him)');
select is((select status from public.employees where id = pg_temp.g(50)), 'on_duty', 'enforce, back to back, licence expired (#2579): the guard is back on duty');
select is((select count(*)::int from public.guard_request_licence_holds where request_id = pg_temp.q(51)), 0, 'enforce, back to back, licence expired (#2579): no return hold is left and no blocked_licence_return notice is owed');
select is((select count(*)::int from t_e2 where out_event = 'blocked_licence_return' and out_request_id = pg_temp.q(51)), 0, 'enforce, back to back, licence expired (#2579): the run reports no blocked_licence_return for the newer request');
select is((select l.superseded_at is not null from public.licence_applied_ops l where l.request_id = pg_temp.q(50)), true, 'enforce, back to back (#2579): the older request''s ledger row is spent as the strict inverse of the return');
select is((select count(*)::int from public.licence_applied_ops l where l.request_id = pg_temp.q(51)), 0, 'enforce, back to back (#2579): the newer request never owned a ledger row (it was posted onto the unchanged status)');
select is((select p.ledger_op_id from public.guard_request_postings p where p.request_id = pg_temp.q(51)), (select p.ledger_op_id from public.guard_request_postings p where p.request_id = pg_temp.q(50)), 'both posting rows pin the SAME ledger row: the one live when the newer request was posted onto the older one''s status');

-- a held older return is not suppressed by a newer request that is past its window and holds nothing (R1-B2): the older one returns the guard
select pg_temp.mk(52, 'on_duty', pg_temp.d(100));
select pg_temp.mkdo(52, 52, 'swap_day_off', -8);
select pg_temp.mkdo(53, 52, 'swap_day_off', -6);
insert into public.guard_request_licence_holds (request_id, kind) values (pg_temp.q(52), 'return');
create temp table t_e3 as select * from public.cron_materialize_due_requests(false);
select is((select count(*)::int from t_e3 where out_event = 'auto_returned' and out_request_id = pg_temp.q(52)), 1, 'held older return, newer request past its 4-day window with no hold: the older request returns the guard (fails when any newer request excludes: stranded for good)');
select is((select status from public.employees where id = pg_temp.g(52)), 'on_duty', 'held older return: the guard is back on duty');

-- ======================================================================================================================
-- 7. #2579 / #2558: the newer day-off's return in ENFORCE with an expired licence borrows the older request's ledger row ONLY on a provable posting
-- ======================================================================================================================
create temp table t_ev (tag text, out_event text, out_request_id uuid);
create temp table t_x (k text primary key, v text);
grant all on t_x to authenticated, service_role;
-- enforce + one nightly run + back to report; the events of the run are kept under p_tag
create function pg_temp.enf(p_tag text) returns void language plpgsql as $f$
begin
  update public.licence_posting_settings set mode = 'enforce' where id;
  insert into t_ev select p_tag, out_event, out_request_id from public.cron_materialize_due_requests(false);
  update public.licence_posting_settings set mode = 'report' where id;
end $f$;
create function pg_temp.expire(p_gd int) returns void language sql as $f$ update public.employees set license_expiry_date = pg_temp.d(-5) where id = pg_temp.g(p_gd) $f$;
-- a guard with two day-offs of one type posted through the real materialize path: A (older, owns the ledger row) and B (newer, posted onto the unchanged status)
create function pg_temp.chain(p_gd int, p_a int, p_b int, p_a_off int default -4, p_b_off int default -1) returns void language plpgsql as $f$
begin
  perform pg_temp.mk(p_gd, 'on_duty', pg_temp.d(100));
  perform pg_temp.mkdo(p_a, p_gd, 'swap_day_off', p_a_off);
  perform pg_temp.mkdo(p_b, p_gd, 'swap_day_off', p_b_off);
  perform pg_temp.expire(p_gd);
end $f$;
create function pg_temp.mvof(p_rq int) returns uuid language sql as $f$ select materialized_movement_id from public.guard_requests where id = pg_temp.q(p_rq) $f$;
create function pg_temp.posts(p_rq int) returns int language sql as $f$ select count(*)::int from public.guard_request_postings where request_id = pg_temp.q(p_rq) $f$;
create function pg_temp.liveop(p_gd int) returns bigint language sql as $f$ select id from public.licence_applied_ops where employee_id = pg_temp.g(p_gd) and superseded_at is null $f$;
-- a request approved and due but not materialized
create function pg_temp.mkap(p_rq int, p_gd int, p_type text, p_start int, p_link uuid default null) returns void language sql as $f$
  insert into public.guard_requests (id, request_type, status, subject_guard_id, filing_supervisor_id, detachment_id, start_date, end_date, date_submitted, approved_by, approved_at, materialized_movement_id)
  values (pg_temp.q(p_rq), p_type, 'approved', pg_temp.g(p_gd), 'a8a8a8a8-0000-4000-8000-0000000000a3', 'd8d8d8d8-0000-4000-8000-000000000001', pg_temp.d(p_start), pg_temp.d(p_start), pg_temp.d(p_start - 3),
          'a8a8a8a8-0000-4000-8000-0000000000a1', now(), p_link) $f$;
-- a movement of guard p_gd that was applied (or not)
create function pg_temp.mkmv(p_gd int, p_applied boolean default true) returns uuid language sql as $f$
  insert into public.guard_movement_reports (submitted_by, guard_id, detachment_id, movement_type, effective_date, expected_return, notes, review_status, applied_to_status)
  values ('a8a8a8a8-0000-4000-8000-0000000000a3', pg_temp.g(p_gd), 'd8d8d8d8-0000-4000-8000-000000000001', 'swap_day_off', pg_temp.d(-4), pg_temp.d(-4), null, 'acknowledged', p_applied) returning id $f$;
-- the verdict of one nightly run for request p_rq of guard p_gd that stayed ELIGIBLE: refused with the hold AND the notice (a fixture that fell out of the selection fails)
create function pg_temp.denied(p_tag text, p_rq int, p_gd int) returns text language sql as $f$
  select case
    when exists (select 1 from t_ev where tag = p_tag and out_event = 'auto_returned' and out_request_id = pg_temp.q(p_rq)) then 'returned (auto_returned)'
    when (select e.status from public.employees e where e.id = pg_temp.g(p_gd)) is distinct from (select r.request_type from public.guard_requests r where r.id = pg_temp.q(p_rq)) then 'guard left the day-off: ' || (select e.status from public.employees e where e.id = pg_temp.g(p_gd))
    when not exists (select 1 from public.guard_request_licence_holds h where h.request_id = pg_temp.q(p_rq) and h.kind = 'return') then 'no return hold'
    when not exists (select 1 from t_ev where tag = p_tag and out_event = 'blocked_licence_return' and out_request_id = pg_temp.q(p_rq)) then 'no blocked_licence_return event'
    else 'denied' end $f$;
-- the verdict of one nightly run for a request that K2 asks to wait (the chain was written in THIS transaction): not returned, no hold, no notice, a same_txn retry row, still on the day-off
create function pg_temp.deferred(p_tag text, p_rq int, p_gd int) returns text language sql as $f$
  select case
    when exists (select 1 from t_ev where tag = p_tag and out_event = 'auto_returned' and out_request_id = pg_temp.q(p_rq)) then 'returned (auto_returned)'
    when (select e.status from public.employees e where e.id = pg_temp.g(p_gd)) is distinct from (select r.request_type from public.guard_requests r where r.id = pg_temp.q(p_rq)) then 'guard left the day-off: ' || (select e.status from public.employees e where e.id = pg_temp.g(p_gd))
    when exists (select 1 from public.guard_request_licence_holds h where h.request_id = pg_temp.q(p_rq)) then 'a hold was written'
    when exists (select 1 from t_ev where tag = p_tag and out_request_id = pg_temp.q(p_rq)) then 'an event was written'
    when not exists (select 1 from public.guard_request_cron_retries r where r.request_id = pg_temp.q(p_rq) and r.kind = 'return' and r.reason = 'same_txn') then 'no same_txn retry row'
    else 'deferred' end $f$;
-- the real revert RPC as the editor: to 'pending' (undo-approval) or 'cancelled'
create function pg_temp.rv(p_rq int, p_gd int, p_to text) returns jsonb language plpgsql as $f$
begin
  -- #2900 PR 4: gm_revert_request_bound derives the guard (p_gd is now only documentation), the restore store (a transfer's own detachment_id), the audit actor and role; the linked movement's posting row is the link evidence
  return public.gm_revert_request_bound(pg_temp.q(p_rq), 'approved',
    case p_to when 'pending' then jsonb_build_object('status', 'pending', 'approved_at', null, 'approved_by', null)
              else jsonb_build_object('status', 'cancelled', 'cancelled_at', now()) end,
    jsonb_build_object('reason', 'pgtap'), false, null,
    p_expected_movement_id => (select r.materialized_movement_id from public.guard_requests r where r.id = pg_temp.q(p_rq)), p_expected_restore_det => (select case when r2.request_type = 'transfer' then r2.detachment_id end from public.guard_requests r2 where r2.id = pg_temp.q(p_rq)));
exception when others then
  return jsonb_build_object('sqlstate', sqlstate);
end $f$;
create function pg_temp.try_mat(p_rq int) returns text language plpgsql as $f$
begin perform public.materialize_one_request(pg_temp.q(p_rq), 'admin'); return 'ok';
exception when others then return sqlstate; end $f$;
-- the same, with the DETAIL of the raise (#2647: EWT06 carries both dates as JSON text)
create function pg_temp.try_mat_detail(p_rq int) returns text language plpgsql as $f$
declare v_detail text;
begin perform public.materialize_one_request(pg_temp.q(p_rq), 'admin'); return 'ok';
exception when others then
  get stacked diagnostics v_detail = pg_exception_detail;
  return sqlstate || '|' || coalesce(v_detail, '');
end $f$;
-- the nightly cron's call shape ('cron' as the actor role)
create function pg_temp.try_cron(p_rq int) returns text language plpgsql as $f$
begin perform public.materialize_one_request(pg_temp.q(p_rq), 'cron'); return 'ok';
exception when others then return sqlstate; end $f$;
-- link / status / posting rows / movements of one request, to prove a refusal wrote nothing
create function pg_temp.untouched(p_rq int) returns text language sql as $f$
  select (r.materialized_movement_id is null)::text || ':' || r.status || ':' || (select count(*) from public.guard_request_postings p where p.request_id = r.id)::text
         || ':' || (select count(*) from public.guard_movement_reports m where m.guard_id = r.subject_guard_id)::text
    from public.guard_requests r where r.id = pg_temp.q(p_rq) $f$;

-- ---- the real RPC as every principal (R2): the proof row is minted only by an admin-tier caller or the service ---------------------------------------
select pg_temp.mk(130, 'on_duty', pg_temp.d(100)); select pg_temp.mkap(130, 130, 'swap_day_off', -1);
select pg_temp.mk(131, 'on_duty', pg_temp.d(100)); select pg_temp.mkap(131, 131, 'swap_day_off', -1);
select pg_temp.mk(132, 'on_duty', pg_temp.d(100)); select pg_temp.mkap(132, 132, 'swap_day_off', -1);
select pg_temp.mk(133, 'on_duty', pg_temp.d(100)); select pg_temp.mkap(133, 133, 'swap_day_off', -1);
select pg_temp.mk(134, 'on_duty', pg_temp.d(100)); select pg_temp.mkap(134, 134, 'swap_day_off', -1);
select pg_temp.mk(135, 'on_duty', pg_temp.d(100)); select pg_temp.mkap(135, 135, 'swap_day_off', -1);
select pg_temp.mk(136, 'on_duty', pg_temp.d(100)); select pg_temp.mkap(136, 136, 'swap_day_off', -1);   -- a5, the ordinary classified editor
select pg_temp.mk(137, 'on_duty', pg_temp.d(100)); select pg_temp.mkap(137, 137, 'swap_day_off', -1);   -- service key naming a2 (restricted)
select pg_temp.mk(138, 'on_duty', pg_temp.d(100)); select pg_temp.mkap(138, 138, 'swap_day_off', -1);   -- service key naming a1 (editor)
select pg_temp.mk(139, 'on_duty', pg_temp.d(100)); select pg_temp.mkap(139, 139, 'swap_day_off', -1);   -- no claims at all (owner / pg_cron / migration)
select pg_temp.mk(904, 'on_duty', pg_temp.d(100)); select pg_temp.mkap(904, 904, 'swap_day_off', -1);   -- R1-B1: SET ROLE authenticated with NO claims
select pg_temp.mk(905, 'on_duty', pg_temp.d(100)); select pg_temp.mkap(905, 905, 'swap_day_off', -1);   -- R2-F1: SET ROLE authenticated + service_role claims
select pg_temp.mk(117, 'on_duty', pg_temp.d(100)); select pg_temp.mkap(117, 117, 'swap_day_off', -1);   -- approved by the RESTRICTED a2, posted by the cron
update public.guard_requests set approved_by = 'a8a8a8a8-0000-4000-8000-0000000000a2' where id = pg_temp.q(117);
select pg_temp.as_user('a8a8a8a8-0000-4000-8000-0000000000a1'); set local role authenticated;
insert into t_x values ('rpc_editor', pg_temp.try_mat(130));
reset role;
select pg_temp.as_user('a8a8a8a8-0000-4000-8000-0000000000a2'); set local role authenticated;
insert into t_x values ('rpc_restricted', pg_temp.try_mat(131));
reset role;
select pg_temp.as_user('a8a8a8a8-0000-4000-8000-0000000000a3'); set local role authenticated;
insert into t_x values ('rpc_supervisor', pg_temp.try_mat(132));
reset role;
select pg_temp.as_user('a8a8a8a8-0000-4000-8000-0000000000a4'); set local role authenticated;
insert into t_x values ('rpc_inactive', pg_temp.try_mat(133));
reset role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true); set local role service_role;
insert into t_x values ('rpc_service', pg_temp.try_mat(134));
reset role;
-- R2-B2: role authenticated with claims but NO sub (the gates skip a null auth.uid(), so it materializes) is not the cron: no posting row
select set_config('request.jwt.claims', '{"role":"authenticated"}', true); set local role authenticated;
insert into t_x values ('rpc_nosub', pg_temp.try_mat(135));
reset role;
-- #2647: the same RPC as an ORDINARY classified editor (any allowing classification wins), as a service key naming a user (R4-1: that user), with no claims at all, and as the cron
select pg_temp.as_user('a8a8a8a8-0000-4000-8000-0000000000a5'); set local role authenticated;
insert into t_x values ('rpc_classified', pg_temp.try_mat(136));
reset role;
select set_config('request.jwt.claims', '{"role":"service_role","sub":"a8a8a8a8-0000-4000-8000-0000000000a2"}', true); set local role service_role;
insert into t_x values ('svc_restricted', pg_temp.try_mat(137));
reset role;
select set_config('request.jwt.claims', '{"role":"service_role","sub":"a8a8a8a8-0000-4000-8000-0000000000a1"}', true); set local role service_role;
insert into t_x values ('svc_editor', pg_temp.try_mat(138));
reset role;
select set_config('request.jwt.claims', '', true);
insert into t_x values ('rpc_noclaims', pg_temp.try_mat(139));
-- R1-B1: a session SET ROLE authenticated with NO claims (auth.uid() null, claims null) is not the system either
set local role authenticated;
insert into t_x values ('rpc_roleonly', pg_temp.try_mat(904));
reset role;
-- R2-F1: claims only say what the caller claims to be: service_role claims under SET ROLE authenticated are not the system
select set_config('request.jwt.claims', '{"role":"service_role"}', true); set local role authenticated;
insert into t_x values ('rpc_fakeclaims', pg_temp.try_mat(905));
reset role;
select set_config('request.jwt.claims', '', true);
select set_config('request.jwt.claims', '{"role":"service_role"}', true); set local role service_role;
insert into t_x values ('cron_approver', pg_temp.try_cron(117));
reset role;
select set_config('request.jwt.claims', '', true);
select is((select v from t_x where k = 'rpc_editor') || ':' || pg_temp.posts(130), 'ok:1', 'RPC as the Deployment editor: materializes and records exactly one posting row');
select is((select v from t_x where k = 'rpc_service') || ':' || pg_temp.posts(134), 'ok:1', 'RPC as the service role (the nightly cron): materializes and records exactly one posting row');
select is((select v from t_x where k = 'rpc_restricted') || ':' || pg_temp.posts(131) || ':' || pg_temp.untouched(131), '42501:0:true:approved:0:0', '#2647: RPC as the Deployment-RESTRICTED admin is refused 42501 BEFORE anything is written (it used to materialize without a proof row): no movement, no link, no posting row, still approved');
select is((select v from t_x where k = 'rpc_nosub') || ':' || pg_temp.posts(135) || ':' || pg_temp.untouched(135), '42501:0:true:approved:0:0', '#2647 / R2-B2: an authenticated session with claims but no sub is NOT the system: refused 42501, nothing written (a null uid must not read as the cron)');
select is((select v from t_x where k = 'rpc_supervisor') || ':' || pg_temp.posts(132), 'P0001:0', 'RPC as a supervisor: refused, no posting row and no movement');
select is((select v from t_x where k = 'rpc_inactive') || ':' || pg_temp.posts(133), '42501:0', 'RPC as an inactive admin: refused 42501, no posting row');
select is((select v from t_x where k = 'rpc_classified') || ':' || pg_temp.posts(136), 'ok:1', '#2647: RPC as an ORDINARY classified editor (hr restricted, operations allowed) materializes: the gate is "any allowing classification wins", not "all must allow"');
select is((select v from t_x where k = 'svc_restricted') || ':' || pg_temp.untouched(137), '42501:true:approved:0:0', '#2647 / R4-1: a service key naming the RESTRICTED admin is that admin: refused 42501, no movement (a service key with a sub must not pass as the system)');
select is((select v from t_x where k = 'svc_editor') || ':' || pg_temp.posts(138), 'ok:1', '#2647 / R4-1 allow: a service key naming the Deployment editor materializes (the gate is not a blanket deny of service sessions that carry a sub)');
select is((select v from t_x where k = 'rpc_roleonly') || ':' || pg_temp.posts(904) || ':' || pg_temp.untouched(904), '42501:0:true:approved:0:0', '#2647 / R1-B1: SET ROLE authenticated with no claims at all is NOT the system: refused 42501, nothing written (a claims-free API-role session must not post a request)');
select is((select v from t_x where k = 'rpc_fakeclaims') || ':' || pg_temp.posts(905) || ':' || pg_temp.untouched(905), '42501:0:true:approved:0:0', '#2647 / R2-F1: SET ROLE authenticated with service_role claims is NOT the system: refused 42501, no movement, no posting row (the effective database role must be a trusted principal, not just the claims)');
select is((select v from t_x where k = 'rpc_noclaims') || ':' || pg_temp.posts(139), 'ok:1', '#2647: no claims at all (owner SQL, pg_cron, a migration) is the system: materializes and records the posting row');
select is((select v from t_x where k = 'cron_approver') || ':' || pg_temp.posts(117) || ':' || (pg_temp.mvof(117) is not null)::text, 'ok:1:true', '#2647: the cron (service_role, no sub) posts a due request that a RESTRICTED admin approved: the gate judges the caller, never the approver');
select is((select p.ledger_op_id is not distinct from pg_temp.liveop(130) and p.employee_id = pg_temp.g(130) and p.request_type = 'swap_day_off' and p.movement_id = pg_temp.mvof(130) from public.guard_request_postings p where p.request_id = pg_temp.q(130)),
  true, 'the posting row records the movement, the guard, the type and the ledger row live right after the posting');
update public.guard_requests set reason = 'an unrelated edit' where id = pg_temp.q(130);
select is(pg_temp.posts(130), 1, 'the invalidation trigger does not fire on an unrelated update: the row survives');

-- ---- #2647: the start-date gate (EWT06) for every caller, then the Manila boundary on the actual comparison ---------------------------------------------
select pg_temp.mk(900, 'on_duty', pg_temp.d(100)); select pg_temp.mkap(900, 900, 'swap_day_off', 1);    -- the editor, starting tomorrow
select pg_temp.mk(901, 'on_duty', pg_temp.d(100)); select pg_temp.mkap(901, 901, 'swap_day_off', 1);    -- no claims, starting tomorrow
select pg_temp.mk(902, 'on_duty', pg_temp.d(100)); select pg_temp.mkap(902, 902, 'swap_day_off', 0);    -- the editor, starting today
select pg_temp.as_user('a8a8a8a8-0000-4000-8000-0000000000a1'); set local role authenticated;
insert into t_x values ('early_editor', pg_temp.try_mat_detail(900));
insert into t_x values ('today_editor', pg_temp.try_mat_detail(902));
reset role;
select set_config('request.jwt.claims', '', true);
insert into t_x values ('early_noclaims', pg_temp.try_mat_detail(901));
select is((select split_part(v, '|', 1) || ':' || ((substr(v, position('|' in v) + 1))::jsonb ->> 'start_date') || ':' || ((substr(v, position('|' in v) + 1))::jsonb ->> 'today') from t_x where k = 'early_editor') || ':' || pg_temp.untouched(900),
  'EWT06:' || pg_temp.d(1) || ':' || pg_temp.d(0) || ':true:approved:0:0', '#2647: the editor posting a request that starts tomorrow is refused EWT06 with both dates in the DETAIL (the mapper input) and nothing written (early posting by a direct RPC call)');
select is((select split_part(v, '|', 1) from t_x where k = 'early_noclaims') || ':' || pg_temp.untouched(901), 'EWT06:true:approved:0:0', '#2647: the start-date gate also binds the system path (no claims): a repair script cannot post early either (the app never allowed it)');
select is((select v from t_x where k = 'today_editor') || ':' || pg_temp.posts(902), 'ok:1', '#2647: a request starting TODAY materializes (no off-by-one at the boundary)');
-- the boundary on the actual comparison, deterministic at any wall-clock time: the body pins search_path to public, pg_catalog (pg_catalog listed explicitly, so NOT searched first),
-- so a throwaway public.now() is what its (now() AT TIME ZONE 'Asia/Manila')::date calls. DISCARD PLANS: plpgsql caches plans per session. The window holds only these two calls.
select pg_temp.mk(903, 'on_duty', pg_temp.d(100)); select pg_temp.mkap(903, 903, 'swap_day_off', 0);
update public.guard_requests set start_date = '2026-12-03', end_date = '2026-12-03' where id = pg_temp.q(903);
create function public.now() returns timestamptz language sql as $f$ select '2026-12-02 15:59:59+00'::timestamptz $f$;   -- 23:59:59 on 2 Dec in Manila
discard plans;
select pg_temp.as_user('a8a8a8a8-0000-4000-8000-0000000000a1'); set local role authenticated;
insert into t_x values ('manila_before', pg_temp.try_mat_detail(903));
reset role;
create or replace function public.now() returns timestamptz language sql as $f$ select '2026-12-02 16:00:00+00'::timestamptz $f$;   -- 00:00:00 on 3 Dec in Manila (the UTC date is still 2 Dec)
discard plans;
select pg_temp.as_user('a8a8a8a8-0000-4000-8000-0000000000a1'); set local role authenticated;
insert into t_x values ('manila_after', pg_temp.try_mat_detail(903));
reset role;
drop function public.now();
discard plans;
select set_config('request.jwt.claims', '', true);
select is((select split_part(v, '|', 1) || ':' || ((substr(v, position('|' in v) + 1))::jsonb ->> 'today') from t_x where k = 'manila_before'), 'EWT06:2026-12-02', '#2647: one second before Manila midnight the request of 3 Dec is refused and the DETAIL says today = 2 Dec (proves the fake now() is the one the gate sees; fails if the gate uses a UTC date or a stale cached plan)');
select is((select v from t_x where k = 'manila_after'), 'ok', '#2647: at Manila midnight (UTC still 2 Dec) the same request is accepted: the gate compares the Manila date, not the UTC date, and has no off-by-one at midnight');

-- ---- #2558: a catch-up in ONE cron call writes no false ledger row; and it is the allow path (#2579) ---------------------------------------------------
select pg_temp.mk(60, 'on_duty', pg_temp.d(100)); select pg_temp.mkdo(60, 60, 'swap_day_off', -4);
select pg_temp.mkap(61, 60, 'swap_day_off', -1);                  -- B approved late: the cron materializes it AND returns it in the same call
select pg_temp.expire(60);

-- ---- the deny cases (each fixture stays eligible: the run must write the hold and the notice) ------------------------------------------------------
select pg_temp.mk(62, 'on_duty', pg_temp.d(100)); select pg_temp.mkdo(62, 62, 'swap_day_off', -8); select pg_temp.mkap(63, 62, 'swap_day_off', -4);  -- R2-B1 never materialized
select pg_temp.expire(62);
select pg_temp.chain(64, 64, 65); select pg_temp.mk(66, 'on_duty', pg_temp.d(100)); select pg_temp.mkdo(66, 66, 'swap_day_off', -8); select pg_temp.expire(66);
update public.guard_requests set subject_guard_id = pg_temp.g(66) where id = pg_temp.q(65);                                                       -- R3-B2 re-pointed
select pg_temp.mk(67, 'on_duty', pg_temp.d(100)); select pg_temp.mkdo(67, 67, 'swap_day_off', -8); select pg_temp.expire(67);
insert into public.guard_requests (id, request_type, status, subject_guard_id, filing_supervisor_id, detachment_id, start_date, end_date, date_submitted, approved_by, approved_at, materialized_movement_id)
  select pg_temp.q(68), 'swap_day_off', 'approved', pg_temp.g(67), 'a8a8a8a8-0000-4000-8000-0000000000a3', 'd8d8d8d8-0000-4000-8000-000000000001', pg_temp.d(-4), pg_temp.d(-4), pg_temp.d(-7), 'a8a8a8a8-0000-4000-8000-0000000000a1', now(), r.materialized_movement_id
  from public.guard_requests r where r.id = pg_temp.q(67);                                                                                          -- R4-B1 hand-copied link
select pg_temp.mk(69, 'on_duty', pg_temp.d(100)); select pg_temp.mkdo(69, 69, 'swap_day_off', -8); select pg_temp.expire(69);
select pg_temp.mkap(70, 69, 'swap_day_off', -4, pg_temp.mkmv(69, false));                                                                           -- R5-B1 never applied
select pg_temp.mk(71, 'on_duty', pg_temp.d(100)); select pg_temp.mkdo(71, 71, 'swap_day_off', -8); select pg_temp.mkdo(72, 71, 'swap_day_off', -4); select pg_temp.expire(71);
select pg_temp.mkap(73, 71, 'swap_day_off', -4, pg_temp.mvof(72));                                                                                  -- R6-B1a copy (C newer by id)
select pg_temp.mk(74, 'on_duty', pg_temp.d(100)); select pg_temp.mkdo(74, 74, 'swap_day_off', -8); select pg_temp.mkdo(75, 74, 'swap_day_off', -4); select pg_temp.expire(74);
select pg_temp.mkap(76, 74, 'swap_day_off', -4);
update public.guard_requests set materialized_movement_id = null where id = pg_temp.q(75);
update public.guard_requests set materialized_movement_id = (select m.id from public.guard_movement_reports m where m.guard_id = pg_temp.g(74) and m.id not in (select p.movement_id from public.guard_request_postings p) order by m.created_at limit 1) where id = pg_temp.q(76);   -- R6-B1b moved link
select pg_temp.chain(77, 77, 78); update public.employees set status = 'on_duty' where id = pg_temp.g(77); select pg_temp.mkdo(79, 77, 'swap_day_off', -2);
select pg_temp.expire(77);                                                                                                                          -- P1-1 two leave periods
select pg_temp.chain(80, 80, 81); insert into t_x values ('mv81', pg_temp.mvof(81)::text);
select pg_temp.as_user('a8a8a8a8-0000-4000-8000-0000000000a1'); set local role authenticated;
-- #2900 PR 8: a session has no DELETE on the table; the delete goes through gm_delete_movement (DEFINER, super admin: this user is one)
insert into t_x values ('del81', public.gm_delete_movement(pg_temp.mvof(81))::text);
reset role;
select is((select (v::jsonb)->>'status' from t_x where k = 'del81'), 'deleted', 'id revival: an admin deletes the newer request''s movement through gm_delete_movement (the FK SET NULL nulls the link; no 42501 on the owner-only table)');
select is(pg_temp.posts(81), 0, 'id revival: deleting the movement dropped the posting row (the link change fired the invalidation trigger)');
insert into public.guard_movement_reports (id, submitted_by, guard_id, detachment_id, movement_type, effective_date, expected_return, notes, review_status, applied_to_status)
  values ((select v::uuid from t_x where k = 'mv81'), 'a8a8a8a8-0000-4000-8000-0000000000a3', pg_temp.g(80), 'd8d8d8d8-0000-4000-8000-000000000001', 'swap_day_off', pg_temp.d(-1), pg_temp.d(-1), null, 'acknowledged', true);
update public.guard_requests set materialized_movement_id = (select v::uuid from t_x where k = 'mv81') where id = pg_temp.q(81);   -- the SAME uuid is re-created and re-linked by hand
select pg_temp.chain(89, 89, 90); update public.guard_requests set start_date = pg_temp.d(-9), end_date = pg_temp.d(-9) where id = pg_temp.q(90);   -- P1-4 corrected out of the window
select pg_temp.mk(93, 'on_duty', pg_temp.d(100)); select pg_temp.mkdo(93, 93, 'swap_day_off', -4); select pg_temp.mkdo(94, 93, 'consecutive_day_off', -3); select pg_temp.expire(93);  -- mixed type
select pg_temp.mk(95, 'on_duty', pg_temp.d(100));
insert into t_x values ('mv95', pg_temp.mkmv(95)::text);
select public.licence_note_applied_op_core((select v::uuid from t_x where k = 'mv95'), null, pg_temp.g(95));
update public.employees set status = 'swap_day_off' where id = pg_temp.g(95);
select pg_temp.mkdo(95, 95, 'swap_day_off', -1); select pg_temp.expire(95);                                                                        -- movement-posted day-off, then B
-- the control chain (the allow path of the same shape, in the same run) and the one nightly run for every case above
select pg_temp.chain(98, 98, 99);
select pg_temp.enf('b1');

-- allow
select is((select count(*)::int from t_ev where tag = 'b1' and out_event = 'auto_returned' and out_request_id = pg_temp.q(99)), 1, 'control chain, same run: the newer day-off returns the guard (the denials below are not a broken fixture)');
select is((select count(*)::int from t_ev where tag = 'b1' and out_event = 'materialized' and out_request_id = pg_temp.q(61)) || ':' || (select count(*)::int from t_ev where tag = 'b1' and out_event = 'auto_returned' and out_request_id = pg_temp.q(61)),
  '1:1', 'catch-up in ONE cron call: the late-approved newer day-off is materialized and returned by the same run');
select is((select count(*)::int from public.licence_applied_ops l where l.request_id = pg_temp.q(61)), 0, '#2558: no ledger row names the newer request (a posting that changes nothing leaves no note for the return to take; fails on the unconditional note)');
select is((select l.superseded_at is not null from public.licence_applied_ops l where l.request_id = pg_temp.q(60)), true, '#2558: the older request''s ledger row is spent by the return (the strict inverse), not superseded behind a false row');
-- deny, each with the return hold and the notice
select is(pg_temp.denied('b1', 63, 62), 'denied', 'R2-B1: an approved request never posted borrows nothing (no posting row)');
select is(pg_temp.posts(65) || ':' || pg_temp.denied('b1', 65, 66), '0:denied', 'R3-B2: a request re-pointed at another guard loses its row (the trigger) and borrows nothing from that guard''s older day-off');
select is(pg_temp.posts(68) || ':' || pg_temp.denied('b1', 68, 67), '0:denied', 'R4-B1: a request hand-linked to a copy of another request''s movement has no posting row: denied');
select is(pg_temp.posts(70) || ':' || pg_temp.denied('b1', 70, 69), '0:denied', 'R5-B1: a request linked to a never-applied movement has no posting row: denied');
select is(pg_temp.denied('b1', 73, 71), 'denied', 'R6-B1a: a second request claiming a copied link (newer by id, so the one that returns him) has no row: denied');
select is(pg_temp.posts(75) || ':' || pg_temp.denied('b1', 76, 74), '0:denied', 'R6-B1b: the link moved from B to C: B''s row is dropped by the trigger, C never had one: C denied');
select is(pg_temp.denied('b1', 78, 77), 'denied', 'P1-1: two leave periods: B was posted onto the first period''s ledger row, which is spent; a backdated request''s live row is not borrowed');
select is(pg_temp.posts(81) || ':' || pg_temp.denied('b1', 81, 80), '0:denied', 'P1-3 id revival: the movement''s uuid re-created and re-linked by hand finds no posting row: denied');
select is(pg_temp.posts(90) || ':' || (select count(*)::int from public.guard_request_licence_holds where request_id = pg_temp.q(90))::text || ':' || (select count(*)::int from t_ev where tag = 'b1' and out_request_id = pg_temp.q(90))::text,
  '0:0:0', 'P1-4: a start date corrected out of the window drops the row and the request is neither returned, held nor reported');
select is(pg_temp.deferred('b1', 94, 93), 'deferred', '#2648 K2: a mixed-type chain (swap then consecutive) written in THIS transaction waits a night: no return, no hold, no event, a same_txn retry row (it was held with the notice until K2)');
select is(exists (select 1 from t_ev where tag = 'b1' and out_event = 'auto_returned' and out_request_id = pg_temp.q(95)) and not exists (select 1 from public.guard_request_licence_holds h where h.request_id = pg_temp.q(95)), true,
  '#2648 case 2 (K3): a day-off posted by a witnessed movement (same transaction), then a request B, is RETURNED with no hold (it was held with the notice until K3; flipped on purpose)');
-- undo / cancel of the mixed-type B (it owns its own ledger row, whose prior status is the OTHER day-off) in enforce with an expired licence answers licence_unprovable and writes nothing
update public.licence_posting_settings set mode = 'enforce' where id;
select pg_temp.as_user('a8a8a8a8-0000-4000-8000-0000000000a1'); set local role authenticated;
insert into t_x values ('undo96', pg_temp.rv(94, 93, 'pending')::text), ('cancel96', pg_temp.rv(94, 93, 'cancelled')::text);
reset role;
update public.licence_posting_settings set mode = 'report' where id;
select is((select (v::jsonb)->>'status' || ':' || ((v::jsonb)->>'reason') from t_x where k = 'undo96'), 'conflict:licence_unprovable', 'still held: undo-approval of such a B answers conflict / licence_unprovable');
select is((select (v::jsonb)->>'status' || ':' || ((v::jsonb)->>'reason') from t_x where k = 'cancel96'), 'conflict:licence_unprovable', 'still held: cancel of such a B answers conflict / licence_unprovable');
select is((select status from public.guard_requests where id = pg_temp.q(94)) || ':' || pg_temp.posts(94), 'approved:1', 'nothing written by the refused revert: the request stays approved and keeps its posting row');
-- ---- STALE-ROW table: every predicate of the lender join, on its own. A genuine back-to-back chain (A older, B newer, expired licence, enforce); ONE thing is made wrong
-- as the owner (the posting row edited directly, or the movement / lender row), so the denial can only come from that predicate. Control k11 is untouched and returns.
select pg_temp.chain(100 + k, 140 + 2 * k, 141 + 2 * k) from generate_series(0, 13) k;     -- guard 100+k, A = q(140+2k), B = q(141+2k)
create function pg_temp.sa(k int) returns int language sql as $f$ select 140 + 2 * k $f$;
create function pg_temp.sb(k int) returns int language sql as $f$ select 141 + 2 * k $f$;
update public.guard_request_postings set employee_id = pg_temp.g(98) where request_id = pg_temp.q(pg_temp.sb(0));                                   -- p.employee_id
update public.guard_request_postings set movement_id = pg_temp.mkmv(101) where request_id = pg_temp.q(pg_temp.sb(1));                              -- p.movement_id <> the request's link
update public.guard_request_postings set start_date = start_date + 1 where request_id = pg_temp.q(pg_temp.sb(2));                                  -- p.start_date
update public.guard_request_postings set request_type = 'consecutive_day_off' where request_id = pg_temp.q(pg_temp.sb(3));                         -- p.request_type (the request's type itself is immutable)
update public.guard_movement_reports set guard_id = pg_temp.g(98) where id = pg_temp.mvof(pg_temp.sb(4));                                          -- mv.guard_id
update public.guard_movement_reports set applied_to_status = false where id = pg_temp.mvof(pg_temp.sb(5));                                         -- mv.applied_to_status
update public.guard_request_postings set ledger_op_id = ledger_op_id + 1000000 where request_id = pg_temp.q(pg_temp.sb(6));                        -- p.ledger_op_id: not the live op
delete from public.guard_request_postings where request_id = pg_temp.q(pg_temp.sa(7));                                                             -- lender has no posting row (a pre-migration lender)
update public.guard_request_postings set ledger_op_id = ledger_op_id + 1000000 where request_id = pg_temp.q(pg_temp.sa(8));                        -- q.ledger_op_id: the lender's posting recorded another op
update public.guard_request_postings set movement_id = gen_random_uuid() where request_id = pg_temp.q(pg_temp.sa(9));                              -- q.movement_id <> the live op's movement
update public.guard_request_postings set employee_id = pg_temp.g(98) where request_id = pg_temp.q(pg_temp.sa(10));                                 -- q.employee_id
update public.guard_movement_reports set review_status = 'pending', applied_to_status = false, reviewer_id = null, reviewed_at = null where id = pg_temp.mvof(pg_temp.sa(12));   -- R1-B2 (a) the lender's movement undone after both materialized
update public.guard_movement_reports set review_status = 'cancelled' where id = pg_temp.mvof(pg_temp.sb(13));                                       -- R1-B2 (b) the borrower's movement cancelled (the flag stays true)
-- R2-B1: the movement columns are admin-writable (admin-tier UPDATE policy, no column guard), so a Deployment-RESTRICTED admin flips both back by direct writes:
-- the cancelled borrower to pending, the undone lender to applied. The invalidation trigger on guard_movement_reports already dropped both posting rows, so nothing re-mints the proof.
select pg_temp.as_user('a8a8a8a8-0000-4000-8000-0000000000a2'); set local role authenticated;
-- #2900 PR 8: those direct writes are now refused outright (a session role holds SELECT only on the table), and the movements stay as the owner left them:
select throws_ok($$update public.guard_movement_reports set review_status = 'pending' where id = pg_temp.mvof(pg_temp.sb(13))$$,
  '42501', 'permission denied for table guard_movement_reports', 'R2-B1 (PR 8): a restricted admin cannot flip the cancelled borrower movement back to pending by a direct write (42501)');
select throws_ok($$update public.guard_movement_reports m set review_status = 'acknowledged', applied_to_status = true, prior_status = e.status, prior_detachment_id = e.detachment_id
  from public.employees e where e.id = m.guard_id and m.id = pg_temp.mvof(pg_temp.sa(12))$$,
  '42501', 'permission denied for table guard_movement_reports', 'R2-B1 (PR 8): nor re-apply the undone lender movement by a direct write (42501)');
reset role;
select is((select count(*)::int from public.guard_movement_reports where (id = pg_temp.mvof(pg_temp.sb(13)) and review_status = 'cancelled') or (id = pg_temp.mvof(pg_temp.sa(12)) and review_status = 'pending' and applied_to_status = false)), 2,
  'R2-B1 (PR 8): both movements are exactly as the owner left them (borrower cancelled, lender undone): the refused writes changed nothing');
-- R3-S1: the movement re-assigned to another guard (sb(4), moved at the owner level above) and moved BACK: the cron's live guard check would pass again, so only the trigger's re-assignment arm keeps the proof gone.
-- (R10-B3: the move back is the owner's now: a session role may no longer change guard_id of an applied movement, 20270117100800; the arm under test is the same)
update public.guard_movement_reports set guard_id = pg_temp.g(104) where id = pg_temp.mvof(pg_temp.sb(4));
select set_config('request.jwt.claims', '', true);
-- R1-B3: B materialized through the real RPC by a Deployment-RESTRICTED admin (guard 114) and by a Deployment EDITOR (guard 115); A of both by the cron path
select pg_temp.mk(114, 'on_duty', pg_temp.d(100)); select pg_temp.mkdo(168, 114, 'swap_day_off', -4); select pg_temp.mkap(169, 114, 'swap_day_off', -1);
select pg_temp.mk(115, 'on_duty', pg_temp.d(100)); select pg_temp.mkdo(170, 115, 'swap_day_off', -4); select pg_temp.mkap(171, 115, 'swap_day_off', -1);
select pg_temp.as_user('a8a8a8a8-0000-4000-8000-0000000000a2'); set local role authenticated;
insert into t_x values ('chain_restricted', pg_temp.try_mat(169));
reset role;
insert into t_x values ('chain_restricted_state', pg_temp.untouched(169));    -- the state right after the refusal, before any cron run can post B legitimately
select pg_temp.as_user('a8a8a8a8-0000-4000-8000-0000000000a1'); set local role authenticated;
insert into t_x values ('chain_editor', pg_temp.try_mat(171));
reset role;
select set_config('request.jwt.claims', '', true);
-- a HISTORICAL twin of the old chain_restricted (a request posted before #2579 has no posting row): B posted by the system path, then its posting row deleted by the owner
select pg_temp.mk(116, 'on_duty', pg_temp.d(100)); select pg_temp.mkdo(172, 116, 'swap_day_off', -4); select pg_temp.mkap(173, 116, 'swap_day_off', -1);
insert into t_x values ('chain_historical', pg_temp.try_mat(173));
delete from public.guard_request_postings where request_id = pg_temp.q(173);
select pg_temp.expire(114); select pg_temp.expire(115); select pg_temp.expire(116);

-- ---- R2 lender op pin: all three ids of A recur on a LATER live op that A's posting never recorded --------------------------------------------------
select pg_temp.mk(82, 'on_duty', pg_temp.d(100)); select pg_temp.mkdo(82, 82, 'swap_day_off', -4);
update public.employees set status = 'on_duty' where id = pg_temp.g(82);                                    -- hand return: A's op (op1) is spent
select public.licence_note_applied_op_core(pg_temp.mvof(82), pg_temp.q(82), pg_temp.g(82));                 -- the owner-only note names A's request, movement and guard again ...
update public.employees set status = 'swap_day_off' where id = pg_temp.g(82);                               -- ... and op2 carries them
select pg_temp.mkdo(83, 82, 'swap_day_off', -1); select pg_temp.expire(82);                                -- B is posted onto op2

-- ---- kept-movement undo (AWOL-referenced movement), licence VALID so the undo is authorised --------------------------------------------------------
select pg_temp.mk(84, 'on_duty', pg_temp.d(100)); select pg_temp.mkdo(84, 84, 'swap_day_off', -4); select pg_temp.mkdo(85, 84, 'swap_day_off', -1);
insert into t_x values ('kept85', pg_temp.mvof(85)::text);
-- (the AWOL case belongs to ANOTHER guard: restoring guard 84 to duty would close its own case and free the movement)
insert into public.awol_cases (employee_id, closing_movement_id) values (pg_temp.g(130), pg_temp.mvof(85));
select pg_temp.as_user('a8a8a8a8-0000-4000-8000-0000000000a1'); set local role authenticated;
insert into t_x values ('undo85', pg_temp.rv(85, 84, 'pending')::text);
reset role;
select is((select (v::jsonb)->>'status' || ':' || ((v::jsonb) ? 'movement_kept')::text from t_x where k = 'undo85'), 'restored:true', 'kept movement: the real undo-approval commits and keeps the AWOL-referenced movement');
select is(pg_temp.posts(85) || ':' || (select status from public.guard_requests where id = pg_temp.q(85)), '0:pending', 'kept movement: the posting row is gone after the undo (the link was cleared) and the request is pending');
update public.guard_requests set status = 'approved', approved_at = now(), approved_by = 'a8a8a8a8-0000-4000-8000-0000000000a1' where id = pg_temp.q(85);
select lives_ok($$select public.materialize_one_request(pg_temp.q(85), 'cron')$$, 're-approval + fresh materialization after an undo that kept the movement: no 23505 on the posting row');
select is((select p.movement_id = pg_temp.mvof(85) and p.movement_id::text <> (select v from t_x where k = 'kept85') and p.ledger_op_id is not null from public.guard_request_postings p where p.request_id = pg_temp.q(85)),
  true, 're-materialization: the row holds the NEW movement and a ledger row; the old kept movement is in no row');
select pg_temp.mkap(86, 84, 'swap_day_off', -1, (select v::uuid from t_x where k = 'kept85')); select pg_temp.expire(84);   -- D, hand-linked to the KEPT old movement, newer than B
-- the same undo, the movement is deleted
select pg_temp.mk(87, 'on_duty', pg_temp.d(100)); select pg_temp.mkdo(87, 87, 'swap_day_off', -4); select pg_temp.mkdo(88, 87, 'swap_day_off', -1);
insert into t_x values ('del88', pg_temp.mvof(88)::text);
select pg_temp.as_user('a8a8a8a8-0000-4000-8000-0000000000a1'); set local role authenticated;
insert into t_x values ('undo88', pg_temp.rv(88, 87, 'pending')::text);
reset role;
select is((select (v::jsonb)->>'status' || ':' || ((v::jsonb) ? 'movement_deleted')::text from t_x where k = 'undo88') || ':' || pg_temp.posts(88), 'restored:true:0', 'deleted movement: the real undo-approval restores, deletes the movement and leaves no posting row');
update public.guard_requests set status = 'approved', approved_at = now(), approved_by = 'a8a8a8a8-0000-4000-8000-0000000000a1' where id = pg_temp.q(88);
select lives_ok($$select public.materialize_one_request(pg_temp.q(88), 'cron')$$, 're-approval + fresh materialization after an undo that deleted the movement: no 23505');
select is((select p.movement_id = pg_temp.mvof(88) and p.movement_id::text <> (select v from t_x where k = 'del88') from public.guard_request_postings p where p.request_id = pg_temp.q(88)), true, 're-materialization: the row holds the new movement, never the deleted one');
-- cancel with a kept movement: the link is KEPT, only the status leaves approved
select pg_temp.mk(91, 'on_duty', pg_temp.d(100)); select pg_temp.mkdo(91, 91, 'swap_day_off', -4); select pg_temp.mkdo(92, 91, 'swap_day_off', -1);
insert into public.awol_cases (employee_id, closing_movement_id) values (pg_temp.g(131), pg_temp.mvof(92));
select pg_temp.as_user('a8a8a8a8-0000-4000-8000-0000000000a1'); set local role authenticated;
insert into t_x values ('cancel92', pg_temp.rv(92, 91, 'cancelled')::text);
reset role;
select is((select (v::jsonb)->>'status' || ':' || ((v::jsonb) ? 'movement_kept')::text from t_x where k = 'cancel92'), 'restored:true', 'cancel + kept movement: the real cancel commits and keeps the movement');
select is(pg_temp.posts(92) || ':' || (pg_temp.mvof(92) is not null)::text, '0:true', 'cancel + kept movement: the link is KEPT but the posting row is gone (fails if the trigger ignores the status leaving approved)');
update public.guard_requests set status = 'approved' where id = pg_temp.q(92);                              -- a hand re-approval revives nothing
update public.employees set status = 'swap_day_off' where id = pg_temp.g(91); select pg_temp.expire(91);
select pg_temp.enf('b2');

select is(pg_temp.denied('b2', pg_temp.sb(0), 100), 'denied', 'stale row: posting row of ANOTHER guard (p.employee_id): denied');
select is(pg_temp.denied('b2', pg_temp.sb(1), 101), 'denied', 'stale row: posting row whose movement is not the request''s link (p.movement_id): denied');
select is(pg_temp.denied('b2', pg_temp.sb(2), 102), 'denied', 'stale row: start date differs from the request''s (p.start_date): denied');
select is(pg_temp.denied('b2', pg_temp.sb(3), 103), 'denied', 'stale row: request type differs from the request''s (p.request_type): denied');
select is(pg_temp.posts(pg_temp.sb(4)) || ':' || pg_temp.denied('b2', pg_temp.sb(4), 104), '0:denied', 'stale row: the movement was re-assigned to another guard and put back, both by the owner: the posting row stays dropped, denied (mv.guard_id arm of the trigger)');
select is(pg_temp.denied('b2', pg_temp.sb(5), 105), 'denied', 'stale row: the movement is not applied (mv.applied_to_status): denied');
select is(pg_temp.denied('b2', pg_temp.sb(6), 106), 'denied', 'stale row: pinned to an op that is not the live one (p.ledger_op_id): denied');
select is(pg_temp.denied('b2', pg_temp.sb(7), 107), 'denied', 'stale row: the lender has no posting row (a request posted before this migration): denied');
select is(pg_temp.denied('b2', pg_temp.sb(8), 108), 'denied', 'stale row: the lender''s posting recorded another op (q.ledger_op_id): denied');
select is(pg_temp.denied('b2', pg_temp.sb(9), 109), 'denied', 'stale row: the lender''s movement is not the live op''s (q.movement_id): denied');
select is(pg_temp.denied('b2', pg_temp.sb(10), 110), 'denied', 'stale row: the lender''s posting names another guard (q.employee_id): denied');
select is(pg_temp.denied('b2', pg_temp.sb(12), 112), 'denied', 'R1-B2 (a): the lender''s movement was undone (acknowledged -> pending) after both materialized: B no longer borrows its row, the guard stays on day-off with the hold and the notice');
select is(pg_temp.denied('b2', pg_temp.sb(13), 113), 'denied', 'R1-B2 (b): the borrower''s own movement was cancelled (applied flag still true): no borrow, the guard stays on day-off with the hold and the notice');
select is((select v from t_x where k = 'chain_restricted') || ':' || (select v from t_x where k = 'chain_restricted_state'), '42501:true:approved:0:1', '#2647 (was R1-B3): B posted through the RPC by the Deployment-restricted admin is refused 42501 and stays approved, unlinked and unposted (the guard''s one movement is A''s: B added none) until a later run posts it legitimately (the old "posted without a proof row" path is gone)');
select is((select v from t_x where k = 'chain_historical') || ':' || pg_temp.posts(173) || ':' || pg_temp.denied('b2', 173, 116), 'ok:0:denied', 'R1-B3 (historical twin): B whose posting row is missing (posted before the proof existed) has its return held (hold + notice, guard stays on day-off)');
select is((select v from t_x where k = 'chain_editor') || ':' || pg_temp.posts(171) || ':' || (select count(*)::int from t_ev where tag = 'b2' and out_event = 'auto_returned' and out_request_id = pg_temp.q(171))::text, 'ok:1:1', 'R1-B3 allow: the same chain with B materialized by a Deployment editor returns the guard (the denial above is not a broken fixture)');
select is((select count(*)::int from t_ev where tag = 'b2' and out_event = 'auto_returned' and out_request_id = pg_temp.q(pg_temp.sb(11))), 1, 'stale-row control: the same chain with nothing edited returns the guard in the same run');
select is(pg_temp.denied('b2', 83, 82), 'denied', 'R2 lender op pin: A''s request, movement and guard recur on a later live op that A''s posting never recorded: B is denied');
select is(pg_temp.denied('b2', 86, 84), 'denied', 'kept movement: a request hand-linked to the old kept movement has no posting row: denied');
select is(pg_temp.denied('b2', 92, 91), 'denied', 'cancel + kept movement, hand re-approval: the revived link has no posting row: denied');
-- ======================================================================================================================
-- 8. #2571 / #2663 / #2648 dispatcher (migration 20270111100300_dayoff_return_bounded_locks_later_movement.sql, enforce, licence expired)
-- ======================================================================================================================
-- #2663: an older request's return must not end a LATER, still-running standalone day-off of the same type. Guard 200: A (q300, 4 days back) and B (q301,
-- yesterday) back to back; the editor then files a standalone swap day-off effective today through the real gm_file_movement (it applies at once onto the
-- unchanged status, so it writes no ledger row and B's lender join still matches).
select pg_temp.chain(200, 300, 301);
select pg_temp.as_user('a8a8a8a8-0000-4000-8000-0000000000a1'); set local role authenticated;
insert into t_x values ('mv200', (public.gm_file_movement(jsonb_build_object('row', jsonb_build_object('guard_id', pg_temp.g(200), 'movement_type', 'swap_day_off',
  'detachment_id', 'd8d8d8d8-0000-4000-8000-000000000001', 'effective_date', pg_temp.d(0)), 'expected_status', 'swap_day_off'))) ->> 'status');
reset role;
select pg_temp.enf('c1');
select is((select e.status from public.employees e where e.id = pg_temp.g(200)), 'swap_day_off', '#2663: the older request''s return does NOT end a later, still-running standalone swap day-off (fails on #2658: B returned him)');
select is((select count(*)::int from t_ev where tag = 'c1' and out_request_id = pg_temp.q(301) and out_event in ('auto_returned', 'blocked_licence_return')), 0, '#2663: no auto_returned and no hold notice for the skipped return (silent skip)');
select is((select count(*)::int from public.guard_request_licence_holds where request_id = pg_temp.q(301)), 0, '#2663: no return hold for the skipped return');
select is((select r.reason || ':' || r.retry_count::text || ':' || public.guard_request_cron_retry_ok(pg_temp.q(301), 'return')::text from public.guard_request_cron_retries r where r.request_id = pg_temp.q(301) and r.kind = 'return'),
  'later_movement:1:true', '#2663: exactly one bound retry row keeps the skipped return selectable past its window (without it B would never return after the movement ends)');

-- #2663 in report mode with a VALID licence (the early return exists in every mode): the same skip
select pg_temp.mk(201, 'on_duty', pg_temp.d(100)); select pg_temp.mkdo(302, 201, 'swap_day_off', -1);
select pg_temp.as_user('a8a8a8a8-0000-4000-8000-0000000000a1'); set local role authenticated;
insert into t_x values ('mv201', (public.gm_file_movement(jsonb_build_object('row', jsonb_build_object('guard_id', pg_temp.g(201), 'movement_type', 'swap_day_off',
  'detachment_id', 'd8d8d8d8-0000-4000-8000-000000000001', 'effective_date', pg_temp.d(0)), 'expected_status', 'swap_day_off'))) ->> 'status');
reset role;
-- #2663 allow table: a movement that does not count (not applied, started later than today, older than the request, another type) does NOT keep the request from returning
create function pg_temp.mvx(p_gd int, p_off int, p_type text default 'swap_day_off', p_applied boolean default true) returns uuid language sql as $f$
  insert into public.guard_movement_reports (submitted_by, guard_id, detachment_id, movement_type, effective_date, expected_return, notes, review_status, applied_to_status)
  values ('a8a8a8a8-0000-4000-8000-0000000000a3', pg_temp.g(p_gd), 'd8d8d8d8-0000-4000-8000-000000000001', p_type, pg_temp.d(p_off), pg_temp.d(p_off), null, 'acknowledged', p_applied) returning id $f$;
select pg_temp.mk(202, 'on_duty', pg_temp.d(100)); select pg_temp.mkdo(303, 202, 'swap_day_off', -1); select pg_temp.mvx(202, 0, 'swap_day_off', false);   -- not applied
select pg_temp.mk(203, 'on_duty', pg_temp.d(100)); select pg_temp.mkdo(304, 203, 'swap_day_off', -1); select pg_temp.mvx(203, 2);                         -- starts later than today
select pg_temp.mk(204, 'on_duty', pg_temp.d(100)); select pg_temp.mkdo(305, 204, 'swap_day_off', -2); select pg_temp.mvx(204, -3);                        -- older than the request
select pg_temp.mk(205, 'on_duty', pg_temp.d(100)); select pg_temp.mkdo(306, 205, 'swap_day_off', -1); select pg_temp.mvx(205, 0);                         -- control: a real later running movement
insert into t_ev select 'c2', out_event, out_request_id from public.cron_materialize_due_requests(false);
select is((select e.status from public.employees e where e.id = pg_temp.g(201)), 'swap_day_off', '#2663 (report, valid licence): the skip is the same in every mode');
select is((select count(*)::int from t_ev where tag = 'c2' and out_request_id in (pg_temp.q(303), pg_temp.q(304), pg_temp.q(305)) and out_event = 'auto_returned'), 3,
  '#2663 allow table: a not-applied, a future-dated and an older movement do not keep the return from happening (fails on an over-broad predicate)');
select is((select e.status from public.employees e where e.id = pg_temp.g(205)), 'swap_day_off', '#2663 allow-table control: the same fixture with a real later running movement stays on leave');

-- the dispatcher's mode comes from the owner-code caller, never from a label (22023 otherwise); a non-posting write is 'ok' with nothing issued
select throws_ok($$select public.licence_dayoff_return_grant(null, pg_temp.g(206), null, 'cron_auto_return', 'cron_auto_return', null)$$, '22023', null, 'helper mode: a label is not a mode');
select throws_ok($$select public.licence_dayoff_return_grant(null, pg_temp.g(206), null, null, 'x', null)$$, '22023', null, 'helper mode: NULL is not a mode');
select pg_temp.mk(206, 'on_duty', pg_temp.d(100));
select is(public.licence_dayoff_return_grant(pg_temp.q(399), pg_temp.g(206), 'd8d8d8d8-0000-4000-8000-000000000001', 'nightly', 'x', null) || ':' || public.licence_dayoff_return_grant(pg_temp.q(399), pg_temp.g(206), 'd8d8d8d8-0000-4000-8000-000000000001', 'undo', 'x', null),
  'ok:ok', 'helper: a write that is not a posting answers ok in both modes');

-- OWN (direct owner call): a newer other-type request, a later same-type movement (only on the undo path)
select pg_temp.mk(207, 'on_duty', pg_temp.d(100)); select pg_temp.mkdo(307, 207, 'swap_day_off', -4); select pg_temp.mvx(207, -1);
select pg_temp.mk(208, 'on_duty', pg_temp.d(100)); select pg_temp.mkdo(308, 208, 'swap_day_off', -4); select pg_temp.mkdo(309, 208, 'consecutive_day_off', -1);
select is(public.licence_dayoff_owns_status(pg_temp.q(307), pg_temp.g(207), false) || ':' || public.licence_dayoff_owns_status(pg_temp.q(307), pg_temp.g(207), true), 'true:false', 'OWN: a later applied same-type movement matters only with p_with_movements (the undo path)');
select is(public.licence_dayoff_owns_status(pg_temp.q(308), pg_temp.g(208), false), false, 'OWN: a newer approved, materialized request of the other type owns the status');
select is(public.licence_dayoff_owns_status(pg_temp.q(309), pg_temp.g(208), true), true, 'OWN control: the newest request owns it');

-- an unproven return: report mode writes exactly ONE label named by the label text; enforce writes none and the caller's UPDATE is refused (the existing hold arms)
select pg_temp.mk(210, 'swap_day_off', pg_temp.d(100));
update public.licence_posting_settings set mode = 'report' where id;
select is(public.licence_dayoff_return_grant(pg_temp.q(398), pg_temp.g(210), 'd8d8d8d8-0000-4000-8000-000000000001', 'nightly', 'cron_auto_return', null), 'unproven', 'helper: no proof is unproven');
select is((select count(*)::int from public.licence_posting_grants gr where gr.employee_id = pg_temp.g(210) and gr.kind = 'label' and gr.path = 'cron_auto_return'), 1, 'helper (report): exactly one label naming the path');
select is((select count(*)::int from public.licence_posting_grants gr where gr.employee_id = pg_temp.g(210) and gr.kind = 'reversal'), 0, 'helper (report): no reversal grant without a proof');

-- the note wrapper no longer lets a caller name a request on a ledger row (K0): it is written only by materialize_one_request through the owner core
select pg_temp.mk(209, 'on_duty', pg_temp.d(100)); insert into t_x select 'mv209', pg_temp.mkmv(209)::text;
select pg_temp.as_user('a8a8a8a8-0000-4000-8000-0000000000a1'); set local role authenticated;
select public.licence_note_applied_op(null, pg_temp.q(400), pg_temp.g(209));
select public.licence_note_applied_op((select v::uuid from t_x where k = 'mv209'), null, pg_temp.g(209));
reset role;
select is((select count(*)::int from public.licence_posting_grants gr where gr.employee_id = pg_temp.g(209) and gr.kind = 'op' and gr.op_request_id is not null), 0, 'wrapper: an admin cannot note a REQUEST (fails on F''s wrapper: the row would name it and a return would be authorised for it)');
select is((select count(*)::int from public.licence_posting_grants gr where gr.employee_id = pg_temp.g(209) and gr.kind = 'op' and gr.op_movement_id is not null), 1, 'wrapper control: a movement-only note is still written (the INVOKER callers need it)');

-- two cron calls in ONE transaction (the run lock is re-entrant): the first reports the blocked request, the second adds nothing, never a duplicate or a missing event
select pg_temp.mk(211, 'resigned', pg_temp.d(100)); select pg_temp.mkap(401, 211, 'swap_day_off', 0);
create temp table t_s1 as select * from public.cron_materialize_due_requests(false);
create temp table t_s2 as select * from public.cron_materialize_due_requests(false);
select is((select count(*)::int from t_s1 where out_event = 'blocked' and out_request_id = pg_temp.q(401)) || ':' || (select count(*)::int from t_s2 where out_request_id = pg_temp.q(401)) || ':' ||
  (select count(*)::int from public.guard_request_audit a where a.request_id = pg_temp.q(401) and a.reason like 'materialization blocked: guard record%'), '1:0:1', 'two calls in one transaction: one blocked event, one breadcrumb, nothing duplicated or lost');

-- #2663 allow table, the rest: a cancelled, a withdrawn and a duplicate movement do not count, and R's own movement (effective on its start date, not after it) never
-- keeps R from returning (fails on an over-broad predicate that drops the review_status / duplicate_of / "later than the request" terms)
create function pg_temp.mvr(p_gd int, p_off int, p_review text, p_dup uuid default null) returns uuid language sql as $f$
  insert into public.guard_movement_reports (submitted_by, guard_id, detachment_id, movement_type, effective_date, expected_return, notes, review_status, applied_to_status, duplicate_of)
  values ('a8a8a8a8-0000-4000-8000-0000000000a3', pg_temp.g(p_gd), 'd8d8d8d8-0000-4000-8000-000000000001', 'swap_day_off', pg_temp.d(p_off), pg_temp.d(p_off), null, p_review, true, p_dup) returning id $f$;
select pg_temp.mk(212, 'on_duty', pg_temp.d(100)); select pg_temp.mkdo(310, 212, 'swap_day_off', -1); select pg_temp.mvr(212, 0, 'cancelled');
select pg_temp.mk(213, 'on_duty', pg_temp.d(100)); select pg_temp.mkdo(311, 213, 'swap_day_off', -1); select pg_temp.mvr(213, 0, 'withdrawn');
select pg_temp.mk(214, 'on_duty', pg_temp.d(100)); select pg_temp.mkdo(312, 214, 'swap_day_off', -1); select pg_temp.mvr(214, 0, 'acknowledged', pg_temp.mvr(214, -3, 'acknowledged'));
select pg_temp.mk(215, 'on_duty', pg_temp.d(100)); select pg_temp.mkdo(313, 215, 'swap_day_off', -1);
insert into t_ev select 'c4', out_event, out_request_id from public.cron_materialize_due_requests(false);
select is((select count(*)::int from t_ev where tag = 'c4' and out_event = 'auto_returned' and out_request_id in (pg_temp.q(310), pg_temp.q(311), pg_temp.q(312), pg_temp.q(313))), 4,
  '#2663 allow table: a cancelled, a withdrawn and a duplicate movement do not keep the return from happening, and R''s own movement never does');

-- FK coverage (#2571): every foreign key of every table the cron and materialize_one_request write must point at a row the cron already holds (guard, request, store,
-- submitter), or be one the cron leaves NULL / unchanged / fills with the row it just inserted; anything else could make a nested FK check wait outside the pre-locks.
create function pg_temp.fk_unclassified() returns text language sql as $f$
  select coalesce(string_agg(k.conname, ',' order by k.conname), '') from pg_constraint k
   where k.contype = 'f'
     and k.conrelid in ('public.guard_movement_reports'::regclass, 'public.guard_requests'::regclass, 'public.guard_request_audit'::regclass, 'public.guard_request_postings'::regclass,
                        'public.guard_request_materialize_deferrals'::regclass, 'public.guard_request_licence_holds'::regclass, 'public.guard_request_licence_overrides'::regclass,
                        'public.guard_request_cron_retries'::regclass, 'public.employees_status_audit'::regclass, 'public.employees'::regclass)
     and k.confrelid not in ('public.employees'::regclass, 'public.guard_requests'::regclass, 'public.detachments'::regclass, 'auth.users'::regclass)
     and k.conname not in ('guard_requests_materialized_movement_id_fkey',            -- the movement the cron just inserted
                           'guard_movement_reports_duplicate_of_fkey', 'guard_movement_reports_resulting_movement_id_fkey', 'guard_movement_reports_return_status_audit_id_fkey',
                           'guard_movement_reports_rbtd_ias_record_id_fkey', 'guard_movement_reports_source_leave_application_id_fkey',   -- NULL from the cron
                           'employees_store_id_fkey')                                -- the cron's status / store UPDATE never changes store_id
$f$;
select is(pg_temp.fk_unclassified(), '', 'FK coverage: every foreign key of the written tables is pre-locked, just inserted, or NULL / unchanged from the cron');
create table public.zz_fk_cov (id int primary key);
alter table public.guard_request_audit add column zz_cov int references public.zz_fk_cov (id);
select is(pg_temp.fk_unclassified() <> '', true, 'FK coverage negative control: a new foreign key to a table the cron does not pre-lock is reported (the query can fail)');
alter table public.guard_request_audit drop column zz_cov;
drop table public.zz_fk_cov;

-- relied-on pins (#2579 / #2558 and the retry binding): a later PR that changes one of these bodies or the audit trigger fails here and must re-verify the property it relied on
select is((select count(*)::int from pg_proc p join (values
    ('materialize_one_request', '2df4c008c26cc0b109701bdaf680bc3e'), ('licence_grant_reversal_core', '635b7835990e6f728b7ddb9a33ef9a59'), ('licence_posting_guard', 'e3f6907b5e4c8e140dd891ab9670b4cb'),
    ('gm_revert_request_restoring_guard', 'd1c0aead289cb0546dd2f32afe4f4c1f'), ('gm_closed_store_conflict', '4b0a56f9ee0971ba67b5d23b3445973c'),
    ('guard_requests_postings_invalidate', 'f24605cb6a1433db8f0645b91e1a3c81'), ('licence_note_applied_op_core', 'fd2c7092e2244e182b784fb8f0d82b31'),
    ('log_employee_status_change', 'e8ee02ec7bbcbe3a44202ab8c09edfa0')) v(f, m) on p.proname = v.f and md5(p.prosrc) = v.m where p.pronamespace = 'public'::regnamespace), 8,
  'pins: the eight bodies the bounded locks and the retry binding rely on are unchanged (re-verify the relied-on property and re-take the md5 when this fails)');
select is((select t.tgenabled::text || ':' || p.proname from pg_trigger t join pg_proc p on p.oid = t.tgfoid where t.tgrelid = 'public.employees'::regclass and t.tgname = 'trg_employees_status_audit'),
  'O:log_employee_status_change', 'pins: the status-audit trigger is enabled and calls log_employee_status_change (the retry binding reads its ids)');
select is((select count(*)::int from pg_trigger t join pg_proc p on p.oid = t.tgfoid where t.tgrelid = 'public.employees'::regclass and not t.tgisinternal and (t.tgtype & 2) = 2 and p.prosrc ~* 'new\.status\s*:='), 0,
  'pins: no BEFORE trigger on employees assigns NEW.status (the audit trigger is AFTER UPDATE OF status and would miss it)');

-- ======================================================================================================================
-- 9. #2648 cases 1 and 3a/3b (migration 20270113100200_dayoff_return_mixed_type_chain.sql, enforce, licence expired): K2, the two-step inverse
-- ======================================================================================================================
-- Everything here is written in ONE transaction, so a valid chain is always 'deferred' (L.applied_txid = txid_current(): the trigger's rule 3 would turn L into a false row); the
-- committed allow paths (returned, undo, cancel) are the sql-arms spec 20270113100200-dayoff-return-mixed-chain.mjs. Here: every predicate on its own is DENIED with hold + notice
-- (an edit made as the owner to ONE fact of an otherwise valid chain), against an untouched control that is deferred.
-- A mixed chain: A (swap) far outside its return window, then B (consecutive) inside its own; guard 300 + k, A = q(500 + 3k), B = q(501 + 3k), C = q(502 + 3k)
create function pg_temp.mixed(k int, p_a_type text default 'swap_day_off', p_b_type text default 'consecutive_day_off', p_a_off int default -9, p_b_off int default -3) returns void language plpgsql as $f$
begin
  perform pg_temp.mk(300 + k, 'on_duty', pg_temp.d(100));
  perform pg_temp.mkdo(500 + 3 * k, 300 + k, p_a_type, p_a_off);
  perform pg_temp.mkdo(501 + 3 * k, 300 + k, p_b_type, p_b_off);
  perform pg_temp.expire(300 + k);
end $f$;
create function pg_temp.opof(p_rq int) returns bigint language sql as $f$ select ledger_op_id from public.guard_request_postings where request_id = pg_temp.q(p_rq) $f$;
select pg_temp.mixed(0);                                                                                         -- control: untouched
select pg_temp.mixed(1);  update public.licence_applied_ops set superseded_by = null where id = pg_temp.opof(503);                                  -- (1) an unnoted change between the steps: P was not replaced by L
select pg_temp.mixed(2);  update public.licence_applied_ops set prior_status = 'borrowed' where id = pg_temp.opof(506);                             -- (2) P was entered from borrowed, not on_duty
select pg_temp.mixed(3);  update public.licence_applied_ops set prior_detachment_id = 'd8d8d8d8-0000-4000-8000-000000000002' where id = pg_temp.opof(509);   -- (3) P's prior store differs
select pg_temp.mixed(4);  delete from public.guard_request_postings where request_id = pg_temp.q(512);                                              -- (4) P's posting deleted
select pg_temp.mixed(5);  update public.guard_request_postings set ledger_op_id = ledger_op_id + 1000000 where request_id = pg_temp.q(515);          -- (5) q_P.ledger_op_id names another row
select pg_temp.mixed(6);                                                                                                                              -- (6) P's movement cancelled, as the owner with the invalidation triggers off (they would drop the row)
set local session_replication_role = replica;
update public.guard_movement_reports set review_status = 'cancelled' where id = pg_temp.mvof(518);
set local session_replication_role = origin;
-- (7) three steps: A swap, B consecutive, then C swap onto B's row: C's row replaced B's, whose own prior is a day-off, not on_duty
select pg_temp.mk(307, 'on_duty', pg_temp.d(100)); select pg_temp.mkdo(521, 307, 'swap_day_off', -9); select pg_temp.mkdo(522, 307, 'consecutive_day_off', -8); select pg_temp.mkdo(523, 307, 'swap_day_off', -3);
select pg_temp.expire(307);
-- (8) L from a movement-noted row: A swap, then a standalone consecutive movement noted with its id (request NULL), then B consecutive posted onto that row
select pg_temp.mk(308, 'on_duty', pg_temp.d(100)); select pg_temp.mkdo(524, 308, 'swap_day_off', -9);
insert into t_x values ('mv308', pg_temp.mvx(308, -5, 'consecutive_day_off')::text);
select public.licence_note_applied_op_core((select v::uuid from t_x where k = 'mv308'), null, pg_temp.g(308));
update public.employees set status = 'consecutive_day_off' where id = pg_temp.g(308);
select pg_temp.mkdo(526, 308, 'consecutive_day_off', -3); select pg_temp.expire(308);
-- (9) out of order: the consecutive (start -3) is materialized FIRST, the backdated swap (start -4) after it
select pg_temp.mk(309, 'on_duty', pg_temp.d(100)); select pg_temp.mkdo(527, 309, 'consecutive_day_off', -3); select pg_temp.mkdo(528, 309, 'swap_day_off', -4); select pg_temp.expire(309);
-- (10) a newer approved, materialized request of the other type (OWN): swap C yesterday, linked to a movement, with no status change of its own
select pg_temp.mixed(10); select pg_temp.mkap(532, 310, 'swap_day_off', -1, pg_temp.mkmv(310));
select pg_temp.enf('b3');

select is(pg_temp.deferred('b3', 501, 300), 'deferred', 'K2 control (swap then consecutive, one transaction): waits a night, no hold, no event, a same_txn retry row (every denial below is not a broken fixture)');
select is(pg_temp.denied('b3', 504, 301), 'denied', 'K2 (1): an unnoted change between the steps (P.superseded_by is not L): denied, hold + notice');
select is(pg_temp.denied('b3', 507, 302), 'denied', 'K2 (2): P was entered from borrowed (P.prior_status): denied, hold + notice');
select is(pg_temp.denied('b3', 510, 303), 'denied', 'K2 (3): P''s prior store differs from the others (all stores equal): denied, hold + notice');
select is(pg_temp.denied('b3', 513, 304), 'denied', 'K2 (4): P''s posting deleted (no q_P): denied, hold + notice');
select is(pg_temp.denied('b3', 516, 305), 'denied', 'K2 (5): q_P.ledger_op_id names another row (the four-way pin): denied, hold + notice');
select is(pg_temp.denied('b3', 519, 306), 'denied', 'K2 (6): P''s movement cancelled although its posting row survived (the movement is read now): denied, hold + notice');
select is(pg_temp.denied('b3', 523, 307), 'denied', 'K2 (7): three steps (P was itself entered from a day-off): denied, hold + notice');
select is(pg_temp.denied('b3', 526, 308), 'denied', 'K2 (8): L written from a movement-noted row (no request, no q_L): denied, hold + notice');
select is(pg_temp.denied('b3', 528, 309), 'denied', 'K2 (9): out of order, a backdated swap materialized after a newer consecutive: denied, hold + notice');
select is(pg_temp.denied('b3', 531, 310), 'denied', 'K2 (10): a newer approved, materialized request of the other type owns the status (OWN): denied, hold + notice');
-- the direct owner call: the control is 'defer' while L belongs to this transaction and 'ok' once it does not (the allow side of every predicate above); the undo mode is the same
select is(public.licence_dayoff_chain_proof(pg_temp.q(501), pg_temp.g(300), 'd8d8d8d8-0000-4000-8000-000000000001', false), 'defer', 'K2 direct (nightly): L written by this transaction answers defer');
update public.licence_applied_ops set applied_txid = applied_txid - 1 where employee_id = pg_temp.g(300);
select is(public.licence_dayoff_chain_proof(pg_temp.q(501), pg_temp.g(300), 'd8d8d8d8-0000-4000-8000-000000000001', false) || ':' || public.licence_dayoff_chain_proof(pg_temp.q(501), pg_temp.g(300), 'd8d8d8d8-0000-4000-8000-000000000001', true),
  'ok:ok', 'K2 direct: an L from an earlier transaction answers ok, nightly and undo');
select is(public.licence_dayoff_chain_proof(pg_temp.q(501), pg_temp.g(300), 'd8d8d8d8-0000-4000-8000-000000000002', false) is null, true, 'K2 direct (P1-8): the same chain asked for ANOTHER store answers NULL (every store must equal the requested one)');

-- the public undo issuer: the label p_path is only the text of the grant's path column, never the mode (Rev 4). Guard 320: A swap, B swap borrowed from A (older), C swap borrowed on top (newer, active):
-- the older B must NOT be reversed under any label while C owns the leave (OWN on the undo path); C itself, the newest, is
select pg_temp.mk(320, 'on_duty', pg_temp.d(100)); select pg_temp.mkdo(640, 320, 'swap_day_off', -9); select pg_temp.mkdo(641, 320, 'swap_day_off', -6); select pg_temp.mkdo(642, 320, 'swap_day_off', -2);
select pg_temp.expire(320);
update public.licence_posting_settings set mode = 'enforce' where id;
select pg_temp.as_user('a8a8a8a8-0000-4000-8000-0000000000a1'); set local role authenticated;
insert into t_x values
  ('lbl_cron',   public.licence_grant_reversal_request(pg_temp.q(641), pg_temp.g(320), null, false, false, null, 'cron_auto_return')),
  ('lbl_revert', public.licence_grant_reversal_request(pg_temp.q(641), pg_temp.g(320), null, false, false, null, 'gm_revert_request_restoring_guard')),
  ('lbl_x',      public.licence_grant_reversal_request(pg_temp.q(641), pg_temp.g(320), null, false, false, null, 'x'));
reset role;
select is((select v from t_x where k = 'lbl_cron') || ':' || (select count(*)::int from public.licence_posting_grants gr where gr.employee_id = pg_temp.g(320) and gr.kind = 'reversal'), 'refused:0', 'undo issuer, label cron_auto_return: the older borrowed B is refused while a newer same-type C is active, no reversal grant (fails when the label picks the nightly mode and skips OWN)');
select is((select v from t_x where k = 'lbl_revert') || ':' || (select count(*)::int from public.licence_posting_grants gr where gr.employee_id = pg_temp.g(320) and gr.kind = 'reversal'), 'refused:0', 'undo issuer, label gm_revert_request_restoring_guard: refused, no reversal grant');
select is((select v from t_x where k = 'lbl_x') || ':' || (select count(*)::int from public.licence_posting_grants gr where gr.employee_id = pg_temp.g(320) and gr.kind = 'reversal'), 'refused:0', 'undo issuer, label x: refused, no reversal grant');
select pg_temp.as_user('a8a8a8a8-0000-4000-8000-0000000000a1'); set local role authenticated;
insert into t_x values ('lbl_newest', public.licence_grant_reversal_request(pg_temp.q(642), pg_temp.g(320), null, false, false, null, 'x'));
reset role;
update public.licence_posting_settings set mode = 'report' where id;
select is((select v from t_x where k = 'lbl_newest') || ':' || (select count(*)::int from public.licence_posting_grants gr where gr.employee_id = pg_temp.g(320) and gr.kind = 'reversal'), 'reversal:1', 'undo issuer allow control: the newest same-type C (borrowed) is reversed through its lender, exactly one reversal grant');
select pg_temp.as_user('a8a8a8a8-0000-4000-8000-0000000000a3'); set local role authenticated;
select is(public.licence_grant_reversal_request(pg_temp.q(642), pg_temp.g(320), null, false, false, null, 'x'), 'proceed', 'undo issuer: a supervisor (not admin tier) gets proceed and nothing issued (the prologue is unchanged)');
reset role;

-- grants of the two replaced functions: the issuer keeps authenticated + service_role (the INVOKER revert and its service callers), the proof stays closed
select is((select has_function_privilege('authenticated', 'public.licence_grant_reversal_request(uuid,uuid,uuid,boolean,boolean,text,text)', 'EXECUTE')::text || ':' || has_function_privilege('service_role', 'public.licence_grant_reversal_request(uuid,uuid,uuid,boolean,boolean,text,text)', 'EXECUTE')::text
    || ':' || has_function_privilege('anon', 'public.licence_grant_reversal_request(uuid,uuid,uuid,boolean,boolean,text,text)', 'EXECUTE')::text), 'true:true:false', 'grants: the undo issuer keeps authenticated and service_role EXECUTE and gives anon none');
set local role authenticated;
select throws_ok($$select public.licence_dayoff_chain_proof(null, null, null, false)$$, '42501', null, 'grants: K2 is owner-only (authenticated EXECUTE denied)');
reset role;
-- relied-on pins (Fable P2-3): the PR-A bodies B routes through, and the tail of licence_grant_reversal that the issuer copies; a later PR that changes one fails here and re-takes the md5
select is((select count(*)::int from pg_proc p join (values
    ('licence_dayoff_return_grant', 'b2708f75b500e186bb6fd88a43a50340'), ('licence_dayoff_owns_status', '21256412460cecd0520b51840a5c318c'), ('licence_dayoff_record_proof', '1de82024116f6b8144a91fdfa658fdbf'),
    ('cron_materialize_due_requests', 'e9b03b7ca4367eeb7fab8986ea564515'), ('licence_grant_reversal', '0c3038dbeb0774d80261314398609b4a')) v(f, m) on p.proname = v.f and md5(p.prosrc) = v.m where p.pronamespace = 'public'::regnamespace), 5,
  'pins: the dispatcher, OWN, K3 (20270117100500), the cron and licence_grant_reversal (whose tail the undo issuer copies) are unchanged (re-verify the relied-on property and re-take the md5 when this fails)');
select is((select count(*)::int from public.licence_posting_grants gr where gr.employee_id = pg_temp.g(300) and gr.kind = 'label'), 0, 'K2 deferred / denied writes no label in enforce mode (a label is written only in report mode)');

-- ======================================================================================================================
-- 10. #2648 case 2 and 3c (migration 20270117100500_dayoff_return_status_change_record.sql, enforce, licence expired): the owner-only status-change record and K3
-- ======================================================================================================================
-- A day-off reached by a movement or by HR (no ledger row names B, no lender), then B posted onto it. Everything here is ONE transaction; the cases that need separate
-- committed transactions (a witness from an EARLIER transaction, the rekey as the restricted admin, bulk undo, the real undo / cancel, rollback) are the sql-arms spec
-- 20270117100500-dayoff-return-status-change.mjs. Each fixture below is its own guard, one nightly run decides them all.
set local request.jwt.claims = '';
set local request.jwt.claim.sub = '';
create function pg_temp.cl(p_sub text, p_role text default 'authenticated') returns text language sql as $f$
  select case when p_sub is null then json_build_object('role', p_role)::text else json_build_object('sub', p_sub, 'role', p_role)::text end $f$;
create function pg_temp.setcl(p_claims text, p_legacy_sub text default '') returns void language plpgsql as $f$
begin perform set_config('request.jwt.claims', coalesce(p_claims, ''), true); perform set_config('request.jwt.claim.sub', p_legacy_sub, true); end $f$;
-- a status write of guard p_n (on duty, valid licence) onto p_to with the given identity, as the owner; the stamp the record took
create function pg_temp.stamp(p_n int, p_claims text, p_legacy_sub text default '') returns text language plpgsql as $f$
begin
  perform pg_temp.mk(p_n, 'on_duty', pg_temp.d(100));
  perform pg_temp.setcl(p_claims, p_legacy_sub);
  update public.employees set status = 'swap_day_off' where id = pg_temp.g(p_n);
  perform pg_temp.setcl('');
  return (select c.writer || ':' || c.source_kind from public.licence_status_changes c where c.employee_id = pg_temp.g(p_n));
end $f$;
-- the guard reached its day-off by a direct write with the given identity, then B (a swap request that started p_boff days from today) is materialized for real; licence still valid
create function pg_temp.c2(p_n int, p_claims text default null, p_boff int default -1) returns void language plpgsql as $f$
begin
  perform pg_temp.mk(p_n, 'on_duty', pg_temp.d(100));
  perform pg_temp.setcl(p_claims);
  update public.employees set status = 'swap_day_off' where id = pg_temp.g(p_n);
  perform pg_temp.setcl('');
  update public.licence_status_changes set changed_on = pg_temp.d(-4) where employee_id = pg_temp.g(p_n);   -- the change precedes B's start (one transaction cannot span nights)
  perform pg_temp.mkdo(p_n + 1000, p_n, 'swap_day_off', p_boff);
end $f$;
create function pg_temp.returned(p_tag text, p_rq int, p_gd int) returns text language sql as $f$
  select case
    when not exists (select 1 from t_ev where tag = p_tag and out_event = 'auto_returned' and out_request_id = pg_temp.q(p_rq)) then 'not returned: ' || (select e.status from public.employees e where e.id = pg_temp.g(p_gd))
    when exists (select 1 from public.guard_request_licence_holds h where h.request_id = pg_temp.q(p_rq)) then 'returned with a hold'
    else 'returned' end $f$;
create function pg_temp.src(p_n int) returns uuid language sql as $f$ select source_movement_id from public.licence_status_changes where employee_id = pg_temp.g(p_n) $f$;
create function pg_temp.priv_deny(p_role text) returns int language plpgsql as $f$
declare n int := 0; t text;
begin
  execute format('set local role %I', p_role);
  foreach t in array array['licence_status_changes', 'licence_movement_apply_witness', 'licence_status_source_tombstones'] loop
    begin execute format('select 1 from public.%I limit 1', t); exception when insufficient_privilege then n := n + 1; end;
    begin execute format('insert into public.%I select * from public.%I', t, t); exception when insufficient_privilege then n := n + 1; end;
    begin execute format('update public.%I set movement_id = movement_id', t); exception when insufficient_privilege or undefined_column then n := n + 1; end;
    begin execute format('delete from public.%I', t); exception when insufficient_privilege then n := n + 1; end;
  end loop;
  begin perform nextval('public.licence_status_change_seq'); exception when insufficient_privilege then n := n + 1; end;
  begin perform setval('public.licence_status_change_seq', 1); exception when insufficient_privilege then n := n + 1; end;
  execute 'reset role';
  return n;
end $f$;

-- ---- owner-only tables and sequence: deny for the three session roles, allow for the owner ------------------------------------------------------------
select is(pg_temp.priv_deny('anon') || ':' || pg_temp.priv_deny('authenticated') || ':' || pg_temp.priv_deny('service_role'), '14:14:14', 'record tables and sequence: SELECT / INSERT / UPDATE / DELETE and nextval / setval are all 42501 for anon, authenticated and service_role (a forgeable or rewindable record)');
select is((select count(*)::int from pg_class c, aclexplode(c.relacl) a where a.grantee = 0 and c.oid in ('public.licence_status_changes'::regclass, 'public.licence_movement_apply_witness'::regclass, 'public.licence_status_source_tombstones'::regclass, 'public.licence_status_change_seq'::regclass)), 0, 'record tables and sequence: no PUBLIC (grantee 0) entry');
select is(has_sequence_privilege('anon', 'public.licence_status_change_seq', 'USAGE,SELECT,UPDATE') or has_sequence_privilege('authenticated', 'public.licence_status_change_seq', 'USAGE,SELECT,UPDATE') or has_sequence_privilege('service_role', 'public.licence_status_change_seq', 'USAGE,SELECT,UPDATE'), false, 'sequence: no session role holds USAGE, SELECT or UPDATE');
select is((select count(*)::int from pg_depend d where d.classid = 'pg_class'::regclass and d.objid = 'public.licence_status_change_seq'::regclass and d.refobjid = 'public.licence_status_changes'::regclass and d.deptype = 'a'), 1, 'sequence is OWNED BY licence_status_changes.change_id (dropping the tables drops it, no DROP SEQUENCE)');
select is((select count(*)::int from pg_trigger t where not t.tgisinternal and t.tgenabled = 'O' and t.tgname in ('licence_movement_apply_witness_ins', 'licence_movement_apply_witness_upd', 'licence_status_source_tombstone_upd', 'licence_status_source_tombstone_del', 'licence_status_change_mark', 'guard_request_postings_pin_status_change')), 6, 'the six triggers exist and are enabled');
select is(('licence_status_change_mark' collate "C") < ('tr_employees_episode_lifecycle' collate "C"), true, 'the employees trigger fires before the lifecycle trigger (the exit''s nested store clearing writes the last record)');

-- ---- the trust stamp (C1 allow + deny; R4-1; the legacy claim spelling; a malformed sub) ----------------------------------------------------------------
select is(pg_temp.stamp(440, pg_temp.cl('a8a8a8a8-0000-4000-8000-0000000000a1')), 'deployment_editor:unnoted', 'stamp: a Deployment editor');
select is(pg_temp.stamp(441, pg_temp.cl('a8a8a8a8-0000-4000-8000-0000000000a2')), 'untrusted:unnoted', 'stamp: the restricted HR admin is untrusted (C1)');
select is(pg_temp.stamp(442, pg_temp.cl(null, 'service_role')), 'system:unnoted', 'stamp: service_role claims without a sub are the system');
select is(pg_temp.stamp(443, ''), 'system:unnoted', 'stamp: no claims at all (pg_cron, owner SQL) are the system');
select is(pg_temp.stamp(444, pg_temp.cl(null, 'authenticated')), 'untrusted:unnoted', 'stamp: an authenticated session with claims but no sub is untrusted (not the system)');
select is(pg_temp.stamp(445, pg_temp.cl('a8a8a8a8-0000-4000-8000-0000000000a2', 'service_role')), 'untrusted:unnoted', 'stamp (R4-1): a service-role session that names the restricted admin is that admin, untrusted');
select is(pg_temp.stamp(446, pg_temp.cl('a8a8a8a8-0000-4000-8000-0000000000a1', 'service_role')), 'deployment_editor:unnoted', 'stamp (R4-1): a service-role session that names the editor is the editor');
select is(pg_temp.stamp(447, pg_temp.cl(null, 'service_role'), 'a8a8a8a8-0000-4000-8000-0000000000a2'), 'untrusted:unnoted', 'stamp (the mcdo_set_uir_store shape): service_role claims without a sub plus the legacy claim.sub naming the restricted admin is that admin');
select is(pg_temp.stamp(448, pg_temp.cl('not-a-uuid')), 'untrusted:unnoted', 'stamp: a non-uuid sub is untrusted');
select is((select e.status from public.employees e where e.id = pg_temp.g(448)), 'swap_day_off', 'a malformed sub does not make the record trigger block the status write');

-- ---- the record writer ----------------------------------------------------------------------------------------------------------------------------------
select pg_temp.mk(450, 'on_duty', pg_temp.d(100));
select is((select count(*)::int from public.licence_status_changes where employee_id = pg_temp.g(450)), 0, 'record: none before the first status change');
update public.employees set full_name = 'pgTAP Record One' where id = pg_temp.g(450);
select is((select count(*)::int from public.licence_status_changes where employee_id = pg_temp.g(450)), 0, 'record: an unrelated update (name) writes nothing');
update public.employees set status = 'swap_day_off' where id = pg_temp.g(450);
insert into t_x values ('chg450a', (select change_id::text from public.licence_status_changes where employee_id = pg_temp.g(450)));
update public.employees set status = 'on_duty' where id = pg_temp.g(450);
update public.employees set status = 'swap_day_off' where id = pg_temp.g(450);
select is((select (c.change_id > (select v::bigint from t_x where k = 'chg450a'))::text || ':' || c.prior_status || '>' || c.new_status from public.licence_status_changes c where c.employee_id = pg_temp.g(450)), 'true:on_duty>swap_day_off', 'record: change and change back takes a NEW change_id each time and describes the last change');
update public.employees set detachment_id = 'd8d8d8d8-0000-4000-8000-000000000002' where id = pg_temp.g(450);
select is((select (c.prior_detachment_id <> c.new_detachment_id and c.new_status = 'swap_day_off')::text from public.licence_status_changes c where c.employee_id = pg_temp.g(450)), 'true', 'record: a store change is recorded too');
select pg_temp.mk(451, 'swap_day_off', pg_temp.d(-5));   -- on a day-off with an expired licence: going back ON duty is the posting
update public.licence_posting_settings set mode = 'enforce' where id;
select throws_ok($$update public.employees set status = 'on_duty' where id = pg_temp.g(451)$$, 'EWL01', null, 'record: an expired-licence posting is refused (EWL01) ...');
update public.licence_posting_settings set mode = 'report' where id;
select is((select count(*)::int from public.licence_status_changes where employee_id = pg_temp.g(451)), 0, '... and the refused statement leaves no record');
select pg_temp.mk(452, 'on_duty', pg_temp.d(100)); update public.employees set status = 'resigned' where id = pg_temp.g(452);
select is((select c.new_status || ':' || coalesce(c.new_detachment_id::text, 'null') from public.licence_status_changes c where c.employee_id = pg_temp.g(452)), 'resigned:null', 'record: an exit is described by the FINAL row (the lifecycle trigger''s store clearing is the last write)');

-- ---- the fixtures of one nightly run -------------------------------------------------------------------------------------------------------------------
-- 400 a movement through the real gm_file_movement as the editor; 401 / 402 / 403 / 404 a direct write (no claims, editor, restricted admin, service role naming the restricted admin)
select pg_temp.mk(400, 'on_duty', pg_temp.d(100));
select pg_temp.as_user('a8a8a8a8-0000-4000-8000-0000000000a1'); set local role authenticated;
insert into t_x values ('mv400', (public.gm_file_movement(jsonb_build_object('row', jsonb_build_object('guard_id', pg_temp.g(400), 'movement_type', 'swap_day_off',
  'detachment_id', 'd8d8d8d8-0000-4000-8000-000000000001', 'effective_date', pg_temp.d(-4)), 'expected_status', 'on_duty'))) ->> 'status');
reset role; select pg_temp.setcl('');
select pg_temp.mkdo(1400, 400, 'swap_day_off', -1);
select pg_temp.c2(401); select pg_temp.c2(402, pg_temp.cl('a8a8a8a8-0000-4000-8000-0000000000a1')); select pg_temp.c2(403, pg_temp.cl('a8a8a8a8-0000-4000-8000-0000000000a2'));
select pg_temp.c2(404, pg_temp.cl('a8a8a8a8-0000-4000-8000-0000000000a2', 'service_role'));
-- K3 deny table: each fixture is the control (402) with ONE thing made wrong
select pg_temp.c2(405); update public.employees set status = 'on_duty' where id = pg_temp.g(405); update public.employees set status = 'swap_day_off' where id = pg_temp.g(405);   -- (1) changed after B and back
select pg_temp.c2(406); update public.employees set detachment_id = 'd8d8d8d8-0000-4000-8000-000000000002' where id = pg_temp.g(406);                                          -- (2) store changed after B
select pg_temp.c2(407); set local session_replication_role = replica; update public.guard_request_postings set status_change_id = null where request_id = pg_temp.q(1407); set local session_replication_role = origin;   -- (5) pin NULL
select pg_temp.c2(408); update public.licence_status_changes set writer = 'untrusted' where employee_id = pg_temp.g(408);                                                         -- (6) record edited
select pg_temp.c2(409); delete from public.licence_status_changes where employee_id = pg_temp.g(409);                                                                              -- (6) record deleted
select pg_temp.mk(410, 'on_duty', pg_temp.d(100));
select pg_temp.as_user('a8a8a8a8-0000-4000-8000-0000000000a1'); set local role authenticated;
insert into t_x values ('mv410', (public.gm_file_movement(jsonb_build_object('row', jsonb_build_object('guard_id', pg_temp.g(410), 'movement_type', 'swap_day_off',
  'detachment_id', 'd8d8d8d8-0000-4000-8000-000000000001', 'effective_date', pg_temp.d(-4)), 'expected_status', 'on_duty'))) ->> 'status');
reset role; select pg_temp.setcl('');
select pg_temp.mkdo(1410, 410, 'swap_day_off', -1);
insert into t_x select 'rec' || n, c.writer || ':' || c.source_kind || ':' || (c.source_movement_id is not null)::text || ':' || (c.source_op_id is not null)::text
  from generate_series(400, 404) n join public.licence_status_changes c on c.employee_id = pg_temp.g(n);
-- (17-26) the SOURCE movement of 410-413 withdrawn, edited and edited back
update public.guard_movement_reports set review_status = 'cancelled' where id = pg_temp.src(410);
update public.guard_movement_reports set review_status = 'acknowledged' where id = pg_temp.src(410);                                                                                -- cancelled, then flipped back
select pg_temp.mk(412, 'on_duty', pg_temp.d(100));
select pg_temp.as_user('a8a8a8a8-0000-4000-8000-0000000000a1'); set local role authenticated;
insert into t_x values ('mv412', (public.gm_file_movement(jsonb_build_object('row', jsonb_build_object('guard_id', pg_temp.g(412), 'movement_type', 'swap_day_off',
  'detachment_id', 'd8d8d8d8-0000-4000-8000-000000000001', 'effective_date', pg_temp.d(-4)), 'expected_status', 'on_duty'))) ->> 'status');
reset role; select pg_temp.setcl('');
select pg_temp.mkdo(1412, 412, 'swap_day_off', -1);
update public.guard_movement_reports set effective_date = pg_temp.d(-6) where id = pg_temp.src(412);
update public.guard_movement_reports set effective_date = pg_temp.d(-4) where id = pg_temp.src(412);                                                                                -- re-dated, then back
select pg_temp.mk(413, 'on_duty', pg_temp.d(100));
select pg_temp.as_user('a8a8a8a8-0000-4000-8000-0000000000a1'); set local role authenticated;
insert into t_x values ('mv413', (public.gm_file_movement(jsonb_build_object('row', jsonb_build_object('guard_id', pg_temp.g(413), 'movement_type', 'swap_day_off',
  'detachment_id', 'd8d8d8d8-0000-4000-8000-000000000001', 'effective_date', pg_temp.d(-4)), 'expected_status', 'on_duty'))) ->> 'status');
reset role; select pg_temp.setcl('');
select pg_temp.mkdo(1413, 413, 'swap_day_off', -1);
update public.guard_movement_reports set id = 'f1f1f1f1-0000-4000-8000-0000000004ff' where id = pg_temp.src(413);
update public.guard_movement_reports set id = pg_temp.src(413) where id = 'f1f1f1f1-0000-4000-8000-0000000004ff';  -- rekeyed away and back
select pg_temp.c2(414); update public.licence_status_changes set changed_on = pg_temp.d(0) where employee_id = pg_temp.g(414);                                                     -- (28) an unnoted change dated after R.start_date
select pg_temp.c2(415, null, -3); select pg_temp.mkap(2415, 415, 'consecutive_day_off', -1, pg_temp.mkmv(415));                                                                     -- (29) a newer approved request of the other type owns the status
select pg_temp.mk(416, 'on_duty', pg_temp.d(100)); select pg_temp.setcl(null); update public.employees set status = 'swap_day_off', detachment_id = 'd8d8d8d8-0000-4000-8000-000000000002' where id = pg_temp.g(416);
select pg_temp.setcl(''); select pg_temp.mkdo(1416, 416, 'swap_day_off', -1);                                                                                                        -- (4) status and store together
select pg_temp.mk(417, 'on_duty', pg_temp.d(100)); select pg_temp.setcl(''); update public.employees set status = 'swap_day_off' where id = pg_temp.g(417);
select pg_temp.mkdo(1417, 417, 'consecutive_day_off', -3);                                                                                                                           -- still held: a movement-free swap, then a request of the OTHER type (C3)
-- V3 bulk undo (Codex r2 V3) through the REAL bulk_undo_guard_movement_rows (20270112100000 body, with its moved-on guard): G reached a swap by an HR change, a LATER movement X to the SAME
-- store was applied (G on duty at D1), the bulk undo restores X's prior status. 430: the editor's undo (swap from on_duty, same store); 431: the restricted admin's identical undo;
-- 432: a restore of a swap from ANOTHER off-duty status (X is a consecutive day-off whose prior was the swap: the moved-on guard needs the guard to still show X's target, so a prior that is
-- not a day-off cannot be restored onto a day-off here). 433 is the one-transaction pin of K3 (3): a direct swap written from a consecutive day-off. The source is 'unnoted', no witness needed.
create function pg_temp.mkx(p_gd int, p_mtype text, p_prior text) returns uuid language sql as $f$
  insert into public.guard_movement_reports (submitted_by, guard_id, detachment_id, movement_type, effective_date, expected_return, notes, review_status, applied_to_status, prior_status, prior_detachment_id)
  values ('a8a8a8a8-0000-4000-8000-0000000000a3', pg_temp.g(p_gd), 'd8d8d8d8-0000-4000-8000-000000000001', p_mtype, pg_temp.d(-6), null, null, 'acknowledged', true, p_prior, 'd8d8d8d8-0000-4000-8000-000000000001') returning id $f$;
-- #3291 (R2-F1): the bulk undo restores a swap only while something still holds it, so these three fixtures stand a live standalone swap entry (dated today, applied BEFORE X) behind the restore they prove.
-- Its apply witness is deleted again: the witness is licence evidence that a MOVEMENT wrote the guard's current status, and this entry wrote nothing (the fixture sets the status by hand, as before), so a
-- leftover witness would turn the proved change from 'unnoted' into 'movement' and change what these assertions are about. The holder is read by gm_leave_still_held from the movement row alone.
create function pg_temp.mkhold(p_gd int) returns void language plpgsql as $f$
declare v_id uuid;
begin
  insert into public.guard_movement_reports (submitted_by, guard_id, detachment_id, movement_type, effective_date, expected_return, notes, review_status, applied_to_status)
  values ('a8a8a8a8-0000-4000-8000-0000000000a3', pg_temp.g(p_gd), 'd8d8d8d8-0000-4000-8000-000000000001', 'swap_day_off', pg_temp.d(0), pg_temp.d(0), null, 'acknowledged', true) returning id into v_id;
  delete from public.licence_movement_apply_witness where movement_id = v_id;
end $f$;
-- the real bulk undo of the movement, as the signed-in principal with the app's arguments; its answer (skip reason or 'undone')
create function pg_temp.bu(p_mv uuid, p_sub text) returns text language plpgsql as $f$
declare r text;
begin
  perform pg_temp.setcl(pg_temp.cl(p_sub));
  execute 'set local role authenticated';
  begin
    select case when u.o_undone then 'undone' else u.o_skip_reason end into r from public.bulk_undo_guard_movement_rows(array[p_mv], array[null::uuid], false, null) u;
  exception when others then r := 'denied ' || sqlstate;   -- #2900 PR 3: the DEFINER undo refuses a caller without Deployment edit at its gate (it answered not_undoable under RLS)
  end;
  execute 'reset role';
  perform pg_temp.setcl('');
  return coalesce(r, 'no row');
end $f$;
select pg_temp.mk(430, 'on_duty', pg_temp.d(100)); update public.employees set status = 'swap_day_off' where id = pg_temp.g(430);
select pg_temp.mkhold(430); insert into t_x values ('x430', pg_temp.mkx(430, 'assignment_order', 'swap_day_off')::text); update public.employees set status = 'on_duty' where id = pg_temp.g(430);
insert into t_x values ('bu430', pg_temp.bu((select v::uuid from t_x where k = 'x430'), 'a8a8a8a8-0000-4000-8000-0000000000a1'));
select pg_temp.mk(431, 'on_duty', pg_temp.d(100)); update public.employees set status = 'swap_day_off' where id = pg_temp.g(431);
select pg_temp.mkhold(431); insert into t_x values ('x431', pg_temp.mkx(431, 'assignment_order', 'swap_day_off')::text); update public.employees set status = 'on_duty' where id = pg_temp.g(431);
insert into t_x values ('bu431', pg_temp.bu((select v::uuid from t_x where k = 'x431'), 'a8a8a8a8-0000-4000-8000-0000000000a2'));
select pg_temp.mk(432, 'on_duty', pg_temp.d(100)); update public.employees set status = 'swap_day_off' where id = pg_temp.g(432);
select pg_temp.mkhold(432); insert into t_x values ('x432', pg_temp.mkx(432, 'consecutive_day_off', 'swap_day_off')::text); update public.employees set status = 'consecutive_day_off' where id = pg_temp.g(432);
update public.licence_movement_apply_witness set applied_txid = applied_txid - 1 where guard_id = pg_temp.g(432);   -- X was applied in an EARLIER transaction than its undo (this file is one transaction)
insert into t_x values ('bu432', pg_temp.bu((select v::uuid from t_x where k = 'x432'), 'a8a8a8a8-0000-4000-8000-0000000000a1'));
-- #3291: the holders stood behind the three undos above; their swap day is now over (an ended standalone swap owns nothing, v2.2a), so the nightly run below finds the restored swap exactly as before
update public.guard_movement_reports set effective_date = pg_temp.d(-6), expected_return = pg_temp.d(-6) where movement_type = 'swap_day_off' and guard_id in (pg_temp.g(430), pg_temp.g(431), pg_temp.g(432)) and review_status = 'acknowledged' and notes is null and effective_date = pg_temp.d(0);
insert into t_x select 'st43' || n, g.status || ':' || coalesce(g.detachment_id::text, 'null') || ':' || (select count(*)::text from public.guard_movement_reports r where r.id = (select v::uuid from t_x where k = 'x43' || n))
  from generate_series(0, 2) n join public.employees g on g.id = pg_temp.g(430 + n);   -- the undo's effect, read before the nightly run returns the guards
select pg_temp.mk(433, 'consecutive_day_off', pg_temp.d(100)); select pg_temp.setcl(pg_temp.cl('a8a8a8a8-0000-4000-8000-0000000000a1')); update public.employees set status = 'swap_day_off' where id = pg_temp.g(433); select pg_temp.setcl('');
insert into t_x select 'rec43' || n, c.writer || ':' || c.source_kind || ':' || c.prior_status || '>' || c.new_status from generate_series(0, 3) n join public.licence_status_changes c on c.employee_id = pg_temp.g(430 + n);
update public.licence_status_changes set changed_on = pg_temp.d(-4) where employee_id between pg_temp.g(430) and pg_temp.g(433);   -- the changes precede B's start (one transaction cannot span nights)
select pg_temp.mkdo(1430, 430, 'swap_day_off', -1); select pg_temp.mkdo(1431, 431, 'swap_day_off', -1); select pg_temp.mkdo(1432, 432, 'swap_day_off', -1); select pg_temp.mkdo(1433, 433, 'swap_day_off', -1);
-- witness: a note naming a movement nobody witnessed applied for THIS guard and type: another guard's swap movement (420), this guard's consecutive movement (421)
select pg_temp.mk(420, 'on_duty', pg_temp.d(100)); select pg_temp.mk(421, 'on_duty', pg_temp.d(100)); select pg_temp.mk(422, 'on_duty', pg_temp.d(100));
insert into t_x values ('mvx420', pg_temp.mkmv(422)::text), ('mvx421', pg_temp.mvx(421, -4, 'consecutive_day_off')::text);
select pg_temp.as_user('a8a8a8a8-0000-4000-8000-0000000000a1'); set local role authenticated;
select public.licence_note_applied_op((select v::uuid from t_x where k = 'mvx420'), null, pg_temp.g(420));
select public.licence_note_applied_op((select v::uuid from t_x where k = 'mvx421'), null, pg_temp.g(421));
reset role;
update public.employees set status = 'swap_day_off' where id = pg_temp.g(420); update public.employees set status = 'swap_day_off' where id = pg_temp.g(421);
select pg_temp.setcl('');
select pg_temp.mkdo(1420, 420, 'swap_day_off', -1); select pg_temp.mkdo(1421, 421, 'swap_day_off', -1);
insert into t_x select 'rec' || n, c.writer || ':' || c.source_kind from generate_series(420, 421) n join public.licence_status_changes c on c.employee_id = pg_temp.g(n);
-- R1-F1 / R1-B1: the REAL gm_commit_transition (a supervisor-filed movement acknowledged by the editor: the UPDATE witness trigger fires with the employees write). 460 allow: a pending movement acknowledged,
-- then B: returned. 461 deny: a movement filed as a DUPLICATE (duplicate_of set) is acknowledged and applied by the editor, the original is then deleted (the link clears by ON DELETE SET NULL, no
-- tombstone), then B: held (an ever-duplicated source stays void). 462 / 463 (R1-B2): B's own movement retyped / marked duplicate after B was posted: held.
-- R2-B1: the same duplicate applied by a service-role session with NO user identity (no ledger note: licence_note_applied_op returns at once) is recorded 'system:unverified', never the trusted
-- 'system:unnoted': 464 deny (duplicate, original deleted), B: held; 465 allow (the same call, not a duplicate): 'system:movement', B: returned.
create function pg_temp.mvc(p_id uuid, p_gd int, p_status text, p_dup uuid default null) returns void language sql as $f$
  insert into public.guard_movement_reports (id, submitted_by, guard_id, detachment_id, movement_type, effective_date, expected_return, notes, review_status, applied_to_status, duplicate_of)
  values (p_id, 'a8a8a8a8-0000-4000-8000-0000000000a3', pg_temp.g(p_gd), 'd8d8d8d8-0000-4000-8000-000000000001', 'swap_day_off', pg_temp.d(-4), pg_temp.d(-4), null, p_status, false, p_dup) $f$;
create function pg_temp.ack(p_id uuid, p_gd int, p_from text) returns text language plpgsql as $f$
declare r text; v_det uuid;
begin
  select e.detachment_id into v_det from public.employees e where e.id = pg_temp.g(p_gd);   -- the guard's store right now: what an apply snapshots
  perform pg_temp.as_user('a8a8a8a8-0000-4000-8000-0000000000a1'); execute 'set local role authenticated';
  r := (pg_temp.core_ct(jsonb_build_object('id', p_id, 'from', p_from, 'update', jsonb_build_object('review_status', 'acknowledged', 'applied_to_status', true, 'prior_status', 'on_duty', 'prior_detachment_id', v_det),
         'employee', jsonb_build_object('id', pg_temp.g(p_gd), 'status', 'swap_day_off', 'expected_status', 'on_duty'),
         'audit', jsonb_build_object('from_status', p_from, 'to_status', 'acknowledged', 'actor_id', 'a8a8a8a8-0000-4000-8000-0000000000a1', 'actor_role', 'admin', 'reason', null)))) ->> 'status';
  execute 'reset role'; perform pg_temp.setcl('');
  return r;
end $f$;
create function pg_temp.ack_svc(p_id uuid, p_gd int, p_from text) returns text language plpgsql as $f$
declare r text; v_det uuid;
begin
  select e.detachment_id into v_det from public.employees e where e.id = pg_temp.g(p_gd);   -- the guard's store right now: what an apply snapshots
  perform pg_temp.setcl('{"role":"service_role"}'); execute 'set local role service_role';
  r := (pg_temp.core_ct(jsonb_build_object('id', p_id, 'from', p_from, 'update', jsonb_build_object('review_status', 'acknowledged', 'applied_to_status', true, 'prior_status', 'on_duty', 'prior_detachment_id', v_det),
         'employee', jsonb_build_object('id', pg_temp.g(p_gd), 'status', 'swap_day_off', 'expected_status', 'on_duty'),
         'audit', jsonb_build_object('from_status', p_from, 'to_status', 'acknowledged', 'actor_id', 'a8a8a8a8-0000-4000-8000-0000000000a1', 'actor_role', 'admin', 'reason', null)))) ->> 'status';
  execute 'reset role'; perform pg_temp.setcl('');
  return r;
end $f$;
select pg_temp.mk(460, 'on_duty', pg_temp.d(100)); select pg_temp.mvc('f1f1f1f1-0000-4000-8000-000000000460', 460, 'pending');
insert into t_x values ('ack460', pg_temp.ack('f1f1f1f1-0000-4000-8000-000000000460', 460, 'pending'));
select pg_temp.mkdo(1460, 460, 'swap_day_off', -1);
select pg_temp.mk(461, 'on_duty', pg_temp.d(100)); select pg_temp.mvc('f1f1f1f1-0000-4000-8000-00000000461a', 461, 'acknowledged'); select pg_temp.mvc('f1f1f1f1-0000-4000-8000-000000000461', 461, 'needs_review', 'f1f1f1f1-0000-4000-8000-00000000461a');
insert into t_x values ('ack461', pg_temp.ack('f1f1f1f1-0000-4000-8000-000000000461', 461, 'needs_review'));
delete from public.guard_movement_reports where id = 'f1f1f1f1-0000-4000-8000-00000000461a';
select pg_temp.mkdo(1461, 461, 'swap_day_off', -1);
select pg_temp.mk(464, 'on_duty', pg_temp.d(100)); select pg_temp.mvc('f1f1f1f1-0000-4000-8000-00000000464a', 464, 'acknowledged'); select pg_temp.mvc('f1f1f1f1-0000-4000-8000-000000000464', 464, 'needs_review', 'f1f1f1f1-0000-4000-8000-00000000464a');
insert into t_x values ('ack464', pg_temp.ack_svc('f1f1f1f1-0000-4000-8000-000000000464', 464, 'needs_review'));
delete from public.guard_movement_reports where id = 'f1f1f1f1-0000-4000-8000-00000000464a';
insert into t_x select 'rec464', c.writer || ':' || c.source_kind from public.licence_status_changes c where c.employee_id = pg_temp.g(464);
update public.licence_status_changes set changed_on = pg_temp.d(-4) where employee_id = pg_temp.g(464);   -- the change precedes B's start (one transaction cannot span nights)
select pg_temp.mkdo(1464, 464, 'swap_day_off', -1);
select pg_temp.mk(465, 'on_duty', pg_temp.d(100)); select pg_temp.mvc('f1f1f1f1-0000-4000-8000-000000000465', 465, 'pending');
insert into t_x values ('ack465', pg_temp.ack_svc('f1f1f1f1-0000-4000-8000-000000000465', 465, 'pending'));
insert into t_x select 'rec465', c.writer || ':' || c.source_kind from public.licence_status_changes c where c.employee_id = pg_temp.g(465);
update public.licence_status_changes set changed_on = pg_temp.d(-4) where employee_id = pg_temp.g(465);
select pg_temp.mkdo(1465, 465, 'swap_day_off', -1);
-- R3-B1: a duplicate-marked swap movement retyped to consecutive_day_off while still needs_review, then applied by a no-identity service-role session whose employee patch says swap_day_off: the fallback
-- judges EVERY witness of the guard, whatever its type (an ineligible or other-typed one is unverified), so the record is 'system:unverified', never the trusted 'system:unnoted'. 466 deny, B: held.
select pg_temp.mk(466, 'on_duty', pg_temp.d(100)); select pg_temp.mvc('f1f1f1f1-0000-4000-8000-00000000466a', 466, 'acknowledged'); select pg_temp.mvc('f1f1f1f1-0000-4000-8000-000000000466', 466, 'needs_review', 'f1f1f1f1-0000-4000-8000-00000000466a');
update public.guard_movement_reports set movement_type = 'consecutive_day_off' where id = 'f1f1f1f1-0000-4000-8000-000000000466';
-- R4-B1 (#2834): gm_commit_transition now refuses this exact payload (a swap_day_off status for a movement re-typed to consecutive_day_off, 22023), so the same two writes it made are made
-- directly here: the movement UPDATE (the witness trigger), then the employees UPDATE, one transaction, service role, no user identity. The fallback property under test is the trigger's, not the function's.
select pg_temp.setcl('{"role":"service_role"}'); set local role service_role;
update public.guard_movement_reports set review_status = 'acknowledged', applied_to_status = true where id = 'f1f1f1f1-0000-4000-8000-000000000466';
update public.employees set status = 'swap_day_off' where id = pg_temp.g(466);
reset role; select pg_temp.setcl('');
insert into t_x values ('ack466', 'committed');
insert into t_x select 'rec466', c.writer || ':' || c.source_kind from public.licence_status_changes c where c.employee_id = pg_temp.g(466);
update public.licence_status_changes set changed_on = pg_temp.d(-4) where employee_id = pg_temp.g(466);
select pg_temp.mkdo(1466, 466, 'swap_day_off', -1);
-- R3-S1: the witness's ineligible flag is sticky: the duplicate-marked movement is applied, its original deleted (the link clears), the movement undone and applied AGAIN (the conflict handler sees a
-- clean second application): still recorded unverified.
select pg_temp.mk(467, 'on_duty', pg_temp.d(100)); select pg_temp.mvc('f1f1f1f1-0000-4000-8000-00000000467a', 467, 'acknowledged'); select pg_temp.mvc('f1f1f1f1-0000-4000-8000-000000000467', 467, 'needs_review', 'f1f1f1f1-0000-4000-8000-00000000467a');
select pg_temp.ack_svc('f1f1f1f1-0000-4000-8000-000000000467', 467, 'needs_review');
delete from public.guard_movement_reports where id = 'f1f1f1f1-0000-4000-8000-00000000467a';
update public.guard_movement_reports set review_status = 'needs_review', applied_to_status = false where id = 'f1f1f1f1-0000-4000-8000-000000000467';
update public.employees set status = 'on_duty' where id = pg_temp.g(467);
select pg_temp.ack_svc('f1f1f1f1-0000-4000-8000-000000000467', 467, 'needs_review');
insert into t_x select 'rec467', c.writer || ':' || c.source_kind from public.licence_status_changes c where c.employee_id = pg_temp.g(467);
select pg_temp.c2(462); update public.guard_movement_reports set movement_type = 'consecutive_day_off' where id = pg_temp.mvof(1462);
select pg_temp.c2(463); update public.guard_movement_reports set duplicate_of = (select pg_temp.mkmv(463)) where id = pg_temp.mvof(1463);
-- the pin and its overwrite
select is((select (p.status_change_id = c.change_id)::text from public.guard_request_postings p join public.licence_status_changes c on c.employee_id = p.employee_id where p.request_id = pg_temp.q(1402)), 'true', 'pin: the posting carries the guard''s record at posting time');
update public.guard_request_postings set status_change_id = 1 where request_id = pg_temp.q(1402);
select is((select (p.status_change_id = c.change_id)::text from public.guard_request_postings p join public.licence_status_changes c on c.employee_id = p.employee_id where p.request_id = pg_temp.q(1402)), 'true', 'pin: a supplied value is overwritten by the trigger');
select is((select v from t_x where k = 'rec400'), 'deployment_editor:movement:true:true', 'source: the real gm_file_movement is a witnessed movement with its ledger row');
select is((select v from t_x where k = 'rec401') || ' ' || (select v from t_x where k = 'rec402') || ' ' || (select v from t_x where k = 'rec403') || ' ' || (select v from t_x where k = 'rec404'),
  'system:unnoted:false:false deployment_editor:unnoted:false:false untrusted:unnoted:false:false untrusted:unnoted:false:false', 'source: a direct write is unnoted, stamped by its identity');
select is((select v from t_x where k = 'rec420') || ' ' || (select v from t_x where k = 'rec421'), 'deployment_editor:unverified deployment_editor:unverified', 'witness: a movement-only note naming another guard''s movement, or this guard''s movement of another type, is unverified');
select is((select count(*)::int from public.licence_movement_apply_witness where movement_id = pg_temp.src(400) and applied_txid = txid_current()), 1, 'witness: the applied movement is witnessed with this top-level transaction id');
select pg_temp.expire(n) from generate_series(400, 433) n; select pg_temp.expire(n) from generate_series(460, 466) n;
select pg_temp.enf('c1');
select is(pg_temp.returned('c1', 1400, 400), 'returned', 'case 2 allow: a swap reached by the real gm_file_movement (editor), then B: returned, no hold (held with the notice before K3)');
select is(pg_temp.returned('c1', 1401, 401), 'returned', 'case 2 allow: a direct write with no claims (system, unnoted), then B: returned');
select is(pg_temp.returned('c1', 1402, 402), 'returned', 'case 2 allow: a direct write as the editor (unnoted), then B: returned');
select is((select l.superseded_at is not null from public.licence_applied_ops l where l.id = (select p.ledger_op_id from public.guard_request_postings p where p.request_id = pg_temp.q(1400))), true, 'case 2: the movement''s ledger row is spent by the return (rule 2)');
select is(pg_temp.denied('c1', 1403, 403), 'denied', 'C1 deny: the same write as the restricted admin stays held, with hold + notice');
select is(pg_temp.denied('c1', 1404, 404), 'denied', 'R4-1 deny: a service-role session naming the restricted admin stays held');
select is(pg_temp.denied('c1', 1405, 405), 'denied', 'K3 (1): status changed after B and back: the pin is stale, held');
select is(pg_temp.denied('c1', 1406, 406), 'denied', 'K3 (2): store changed after B: held');
select is(pg_temp.denied('c1', 1407, 407), 'denied', 'K3 (5): pin NULL (a day-off reached before the record existed): held');
select is(pg_temp.denied('c1', 1408, 408), 'denied', 'K3 (6): record edited by the owner to untrusted: held');
select is(pg_temp.denied('c1', 1409, 409), 'denied', 'K3 (6): record deleted: held');
select is(pg_temp.denied('c1', 1410, 410), 'denied', 'K3 (17, 22): the source movement cancelled, then flipped back: the tombstone keeps it held');
select is(pg_temp.denied('c1', 1412, 412), 'denied', 'K3 (20, 25): the source movement re-dated, then edited back: held');
select is(pg_temp.denied('c1', 1413, 413), 'denied', 'K3 (rekey): the source movement rekeyed away and back: held (the tombstone is keyed by OLD.id and NEW.id)');
select is(pg_temp.denied('c1', 1414, 414), 'denied', 'K3 (28): an unnoted change dated after R.start_date: held');
select is(pg_temp.denied('c1', 1415, 415), 'denied', 'K3 (29): a newer approved, materialized request of the other type owns the status (OWN): held');
select is(pg_temp.denied('c1', 1416, 416), 'denied', 'K3 (4): status and store changed together: held');
select is(pg_temp.denied('c1', 1417, 417), 'denied', 'still held: a swap, then a request of the other type (C3): held');
select is(pg_temp.denied('c1', 1420, 420), 'denied', 'witness: a note naming another guard''s movement does not make it the source: held');
select is(pg_temp.denied('c1', 1421, 421), 'denied', 'witness: a note naming this guard''s movement of another type does not make it the source: held');
select is((select v from t_x where k = 'bu430') || ' ' || (select v from t_x where k = 'st430'), 'undone swap_day_off:d8d8d8d8-0000-4000-8000-000000000001:0',
  'bulk undo V3: the editor''s REAL undo restored the swap from on_duty at the same store and deleted X');
select is((select v from t_x where k = 'rec430'), 'deployment_editor:unnoted:on_duty>swap_day_off', 'bulk undo V3: the restore is an unnoted change by the editor, from on_duty (the exact inverse of a trusted change)');
select is(pg_temp.returned('c1', 1430, 430), 'returned', 'bulk undo V3 allow: the editor''s bulk undo of a same-store assignment order, then B: returned (K3), no hold');
-- #2900 PR 0: the restricted admin (hr, Deployment write-restricted) can no longer delete the movement, so the identical undo is refused with nothing restored (it used to restore the swap, stamped untrusted).
-- The Deployment editor's allow is 430 above; the untrusted stamp of a restricted writer is pinned by the stamp (R4-1) tests.
select is((select v from t_x where k = 'bu431') || ' ' || (select v from t_x where k = 'st431'), 'denied 42501 on_duty:d8d8d8d8-0000-4000-8000-000000000001:1', 'bulk undo V3 deny (#2900 PR 3): the restricted admin''s identical undo is refused 42501 by the DEFINER gate: the guard stays on duty and the movement stays');
select is((select v from t_x where k = 'rec431'), 'system:unnoted:swap_day_off>on_duty', 'bulk undo V3 deny (#2900 PR 0): the refused undo wrote no status change (the last one is still the setup''s)');
select is(pg_temp.returned('c1', 1431, 431), 'returned', 'bulk undo V3 deny (#2900 PR 0): nothing untrusted was left behind, so B returns the guard with no hold');
select is((select v from t_x where k = 'bu432') || ' ' || (select v from t_x where k = 'st432'), 'undone swap_day_off:d8d8d8d8-0000-4000-8000-000000000001:0', 'bulk undo other status setup: the editor''s undo restored a swap from a consecutive day-off');
select is((select v from t_x where k = 'rec432'), 'deployment_editor:unnoted:consecutive_day_off>swap_day_off', 'bulk undo other status: the record prior is the other off-duty status, not on_duty');
select is(pg_temp.denied('c1', 1432, 432), 'denied', 'bulk undo other status deny (K3 (3)): a swap restored from another off-duty status: held, with hold + notice');
select is((select v from t_x where k = 'rec433'), 'deployment_editor:unnoted:consecutive_day_off>swap_day_off', 'K3 (3) setup: a direct swap written from a consecutive day-off records that prior');
select is(pg_temp.denied('c1', 1433, 433), 'denied', 'K3 (3): the record prior is not on_duty: held, with hold + notice');
select is((select v from t_x where k = 'ack460') || ' ' || (select v from t_x where k = 'ack461'), 'committed committed', 'R1-F1 setup: the real gm_commit_transition acknowledged both the plain and the duplicate-marked movement');
select is(pg_temp.returned('c1', 1460, 460), 'returned', 'R1-F1 allow: a day-off applied by gm_commit_transition (pending -> acknowledged, the UPDATE witness), then B: returned, no hold');
select is(pg_temp.denied('c1', 1461, 461), 'denied', 'R1-B1 deny: a duplicate-marked movement acknowledged and applied, its original then deleted (the link clears, no tombstone), then B: held (the source is never witnessed)');
select is((select v from t_x where k = 'ack464') || ' ' || (select v from t_x where k = 'ack465') || ' ' || (select v from t_x where k = 'rec464') || ',' || (select v from t_x where k = 'rec465'),
  'committed committed system:unverified,system:movement', 'R2-B1 setup: a service-role session with no user identity applied the duplicate-marked and the plain movement through gm_commit_transition; the duplicate is recorded unverified, the plain one a witnessed movement');
select is(pg_temp.denied('c1', 1464, 464), 'denied', 'R2-B1 deny: a duplicate-marked movement applied by a service-role session with no user identity (no ledger note), its original then deleted, then B: held (not the trusted unnoted)');
select is(pg_temp.returned('c1', 1465, 465), 'returned', 'R2-B1 allow: the same service-role no-identity application of a plain movement, then B: returned, no hold');
select is((select v from t_x where k = 'ack466') || ' ' || (select v from t_x where k = 'rec466'), 'committed system:unverified', 'R3-B1 setup: a duplicate-marked movement retyped to the other day-off type, applied with no user identity under the other status: unverified, not unnoted');
select is(pg_temp.denied('c1', 1466, 466), 'denied', 'R3-B1 deny: the retyped duplicate applied with no user identity (no ledger note) then B: held');
select is((select v from t_x where k = 'rec467'), 'system:unverified', 'R3-S1: a duplicate-marked movement applied, its original deleted, undone and applied again stays unverified (the witness flag is sticky)');
select is(pg_temp.denied('c1', 1462, 462), 'denied', 'R1-B2 deny: B''s own movement retyped to the other day-off type after B was posted: held');
select is(pg_temp.denied('c1', 1463, 463), 'denied', 'R1-B2 deny: B''s own movement marked a duplicate after B was posted: held');
select is((select p.prosrc !~ 'licence_posting_today' and p.prosrc ~ 'clock_timestamp\(\)' from pg_proc p where p.pronamespace = 'public'::regnamespace and p.proname = 'licence_status_change_mark'), true,
  'R1-B3: changed_on is the Manila date at the trigger (after the employee lock wait), not the transaction-start date: a write that waits past midnight must not be dated the day before');
select is(public.licence_dayoff_record_proof(pg_temp.q(1402), pg_temp.g(402), 'd8d8d8d8-0000-4000-8000-000000000001', false), false, 'K3 direct: after the return the guard is no longer on the day-off: false');

-- gm_revert_request_restoring_guard (#2795, 20270117100800) joined the sets: on an undo it writes swap_day_off -> consecutive_day_off (status only, under the guard's lock). The record stamps prior_status
-- swap_day_off, never on_duty, so K3 (licence_dayoff_record_proof needs prior_status = on_duty) can never accept it as a return: it fails closed, like gm_restore_guard_after_request_revert's write.
-- #3116 (20270126100000): the wrapper now also writes employees.detachment_id itself (branch b: a transfer undone while a still-holding leave covers today moves the store, status stays on leave, under the same lock);
-- it is already in the sets below, a leave write is never a posting, and the ledger effect of that store move is the sql-arms spec 20270126100000-undo-keeps-newer-ledger.mjs.
-- accessibility_civil_use_old_site (20270218100000) joined the sets beside accessibility_contact_use_old_site (20270217100200): each writes ONLY civil_status / contact_number of a listed guard under its lock
-- (service_role only), never status or store.
-- _aac_set_address (F6 accessibility address check, 20270120120200) joined the sets: it writes ONLY street / barangay / city (+ clears the geocode on a real change) under the
-- guard's lock, never status or store, so no licence-status record or K3 proof can see it. Its callers are the F6 flag / unflag / rule / hr_decide functions (service_role only).
-- replace_employee_login (#603, 20270411100000) joined the writer and claim-setter sets: service_role only, it refuses unless the actor is an active admin-tier
-- profile with the Human Resources edit right, sets the claim (sub = that actor) as link_account_to_employee does, and writes ONLY user_id / linked_user_ids of
-- the one employee under its lock, never status or store.
-- ---- catalog sets: a new privileged status / store writer or claim-setter appears unreviewed -> this fails and must be reviewed (and the call-site allowlist re-taken) -----------------------
select set_eq($$select proname::text from pg_proc where pronamespace = 'public'::regnamespace and prokind = 'f' and (prosrc ~* 'update\s+(only\s+)?(public\.)?"?employees"?\M' or prosrc ~* 'execute[^;]{0,200}employees')$$,
  $$values ('_aac_set_address'),('accessibility_civil_use_old_site'),('accessibility_contact_use_old_site'),('_apply_roster_shift_backfill'),('_episode_lifecycle_on_status_change'),('_link_profile_to_employee'),('_reseed_employees_run'),('_sync_previous_guard_codes_from_episodes'),('apply_awol_unverified'),('auto_link_account_by_email'),('awol_sync_notice_sequence'),('bulk_apply_guard_movement'),('bulk_undo_guard_movement_rows'),('cron_materialize_due_requests'),('cron_return_due_borrowed'),('dmc_claim_free_text_placeholder'),('doc201_apply_import_writes'),('doc201_apply_renewal'),('doc201_backfill_copy_generations'),('doc201_manual_license_write'),('doc201_manual_record_write'),('doc201_renewal_decide_address'),('doc201_renewal_decide_correction'),('_gm_file_movement_core'),('gm_commit_transition'),('gm_restore_guard_after_request_revert'),('gm_return_borrowed'),('gm_revert_request_bound'),('gm_revert_request_restoring_guard'),('hr_apply_employee_posting'),('hr_create_employee'),('hr_create_employee_v2'),('link_account_to_employee'),('materialize_one_request'),('merge_detachment'),('reclassify_employee'),('replace_employee_login'),('reset_profile_setup'),('revert_awol_unverified'),('submit_accessibility_report'),('sync_latest_uniform_release')$$,
  'catalog: the functions that write employees (status / store writers among them) are exactly the reviewed set (writer inventory of the migration header)');
select set_eq($$select proname::text from pg_proc where pronamespace = 'public'::regnamespace and prokind = 'f' and has_function_privilege('service_role', oid, 'EXECUTE') and (prosrc ~* 'update\s+(only\s+)?(public\.)?"?employees"?\M' or prosrc ~* 'execute[^;]{0,200}employees')$$,
  $$values ('_aac_set_address'),('accessibility_civil_use_old_site'),('accessibility_contact_use_old_site'),('_apply_roster_shift_backfill'),('_episode_lifecycle_on_status_change'),('_reseed_employees_run'),('_sync_previous_guard_codes_from_episodes'),('apply_awol_unverified'),('auto_link_account_by_email'),('awol_sync_notice_sequence'),('bulk_apply_guard_movement'),('bulk_undo_guard_movement_rows'),('cron_materialize_due_requests'),('cron_return_due_borrowed'),('dmc_claim_free_text_placeholder'),('doc201_apply_import_writes'),('doc201_apply_renewal'),('doc201_manual_license_write'),('doc201_manual_record_write'),('doc201_renewal_decide_address'),('doc201_renewal_decide_correction'),('gm_restore_guard_after_request_revert'),('gm_return_borrowed'),('gm_revert_request_restoring_guard'),('link_account_to_employee'),('materialize_one_request'),('merge_detachment'),('reclassify_employee'),('replace_employee_login'),('reset_profile_setup'),('revert_awol_unverified'),('submit_accessibility_report'),('sync_latest_uniform_release')$$,
  'catalog: of those, the ones service_role may EXECUTE are exactly the reviewed set (gm_commit_transition left it: owner-only since #2900 PR 3 file B)');
-- merge_detachment_as (Super Admin "Merge into another store", 20270225100300) joined the claim-setters: service_role only, it refuses unless the actor is an
-- active admin-tier profile, then sets ONLY 'sub' (transaction-local, the existing role claim kept) so merge_detachment records who merged; it writes no
-- employees row itself (merge_detachment, already in the writer sets above, does the store moves).
select set_eq($$select proname::text from pg_proc where pronamespace = 'public'::regnamespace and prosrc ~* 'set_config\(\s*''request\.jwt\.claim'$$,
  $$values ('delete_pending_account'),('link_account_to_employee'),('mcdo_set_uir_store'),('merge_detachment_as'),('replace_employee_login'),('reset_profile_setup')$$, 'catalog: the claim-setting functions (either claim spelling) are exactly the six reviewed ones (an unreviewed one could act for a restricted user)');
select set_eq($$select tgname::text from pg_trigger where tgrelid = 'public.guard_movement_reports'::regclass and not tgisinternal$$,
  $$values ('a_storage_ref_not_retired'),('ao_control_no_days_gate_insert'),('ao_control_no_days_observe'),('ao_control_no_days_unreused_insert'),('ao_control_no_fill_insert'),('ao_control_no_fill_update'),('gm_held_movement_delete'),('gm_held_movement_rekey'),('guard_movement_reports_licence_release_revoke'),('guard_movement_reports_licence_release_revoke_del'),('guard_movement_reports_discipline_notice_guard'),('guard_movement_reports_linked_request_guard'),('guard_movement_reports_postings_invalidate'),('guard_movement_reports_rbtd_approved_seq_guard'),('guard_movement_reports_rbtd_approved_seq_stamp'),('guard_movement_reports_rbtd_link_guard'),('guard_movement_reports_rbtd_order_guard'),('guard_movement_reports_revive_guard'),('guard_movement_reports_stamp_applied_seq'),('licence_movement_apply_witness_ins'),('licence_movement_apply_witness_upd'),('licence_status_source_tombstone_del'),('licence_status_source_tombstone_upd'),('trg_guard_movement_audit'),('trg_guard_movement_import_return_guard'),('trg_guard_movement_reports_guard_return_audit_link'),('trg_guard_movement_reports_guard_returned_by'),('trg_guard_movement_reports_guard_state'),('trg_guard_movement_reports_snapshot_guard'),('trg_guard_movement_resignation_sweep_applied'),('trg_guard_movement_resignation_sweep_guard'),('trg_movement_attachment_ref'),('trg_movement_exit_sub_reason_sync'),('trg_roster_import_movement_record'),('trg_zz_guard_movement_reports_rev')$$,
  'triggers on guard_movement_reports: ours (the #3254 and #3123 AFTER triggers, none of which modify the row) beside the others, listed (trg_zz_guard_movement_reports_rev, 20270302100300, is BEFORE INSERT OR UPDATE, named zz so it fires last: it only moves the rev column, which no witness / tombstone trigger reads; guard_movement_reports_discipline_notice_guard,guard_movement_reports_discipline_notice_guard, 20270215100000, is BEFORE, returns NEW unchanged and only raises for a session role, so it cannot reorder or alter what the witness / tombstone triggers see); a new one is reviewed against the witness / tombstone order');
select is((select count(*)::int from pg_trigger t join pg_proc p on p.oid = t.tgfoid where t.tgrelid = 'public.employees'::regclass and not t.tgisinternal and (t.tgtype & 2) = 0 and p.prosrc ~* 'update\s+(only\s+)?(public\.)?"?employees"?\M' and p.prosrc ~* 'status|detachment_id' and p.proname <> '_episode_lifecycle_on_status_change'), 0,
  'catalog: no other AFTER trigger on employees writes employees (the lifecycle trigger''s store clearing is the only nested status / store write)');
select is((select count(*)::int from pg_proc p join (values
    ('_gm_file_movement_core', 'b44e259c2fbef05f565d7da39c4a33b9'), ('gm_commit_transition', '35448e88dd7009f3256a03e376d94c30'), ('gm_commit_revert_checked', '7172234a6b39a48736e55dda6396f4c5'),
    ('bulk_undo_guard_movement_rows', 'b5065a96db74b802947d11d73f2ea903'), ('bulk_apply_guard_movement', '7ad986a0990c51915c82e5ad4d96deaa'), ('hr_apply_employee_posting', '96d2156290418b07fcd0f1ca8b016173'),
    ('_reseed_employees_run', 'c94478ef53cbb263a7487461f0863997'), ('_episode_lifecycle_on_status_change', '4640e046d0d47353d31cd1654ef60496'),
    ('guard_movement_reports_postings_invalidate', 'bd6f5f52cecf856a30db0d9e081909d0'), ('materialize_one_request', '2df4c008c26cc0b109701bdaf680bc3e'),
    ('licence_dayoff_return_grant', 'b2708f75b500e186bb6fd88a43a50340'), ('licence_dayoff_owns_status', '21256412460cecd0520b51840a5c318c')) v(f, m)
    on p.proname = v.f and md5(p.prosrc) = v.m where p.pronamespace = 'public'::regnamespace), 12,
  'pins: the 12 bodies K3 and the record rely on (_gm_file_movement_core, the body gm_file_movement delegates to since #2900 PR 5, writes the movement BEFORE the employees UPDATE: lock, report INSERT, note, UPDATE; the bulk-undo shape; the inventory writers) are unchanged; re-verify the relied-on property and re-take the md5 when this fails');

-- ======================================================================================================================
-- 11. #2795 (migration 20270117100800_undo_swap_keeps_dayoff.sql): undoing a swap hands the guard back to a STILL-APPROVED consecutive day-off that covers today
-- ======================================================================================================================
-- Failure caught: a guard on an approved Monday-Tuesday consecutive day-off whose Tuesday swap is cancelled was put on_duty, ending a leave that is still approved and
-- running (and, with an expired licence, the same cancel was refused licence_unprovable although no posting to duty was needed). Owner rule 2026-12-01.
-- (a) the consecutive request covers today (yesterday .. today): the swap's cancel / undo-approval returns the guard to consecutive_day_off, with a valid licence and in enforce with an expired one;
-- (b) it ended yesterday and (c) it was cancelled: unchanged, the guard goes on duty.
-- The fixtures materialize as the service (no session user): the section before leaves a supervisor's jwt claims set (reset role does not clear them), and materialize_one_request refuses a signed-in non-admin-tier user.
select set_config('request.jwt.claims', '', true);
create function pg_temp.mkco(p_rq int, p_gd int, p_start int, p_end int) returns void language plpgsql as $f$
begin
  insert into public.guard_requests (id, request_type, status, subject_guard_id, filing_supervisor_id, detachment_id, start_date, end_date, date_submitted, approved_by, approved_at)
  values (pg_temp.q(p_rq), 'consecutive_day_off', 'approved', pg_temp.g(p_gd), 'a8a8a8a8-0000-4000-8000-0000000000a3', 'd8d8d8d8-0000-4000-8000-000000000001', pg_temp.d(p_start), pg_temp.d(p_end), pg_temp.d(p_start - 3),
          'a8a8a8a8-0000-4000-8000-0000000000a1', now());
  perform public.materialize_one_request(pg_temp.q(p_rq), 'cron');
end $f$;
update public.licence_posting_settings set mode = 'report' where id;
select pg_temp.mk(340, 'on_duty', pg_temp.d(100)); select pg_temp.mkco(700, 340, -1, 0); select pg_temp.mkdo(701, 340, 'swap_day_off', 0);   -- (a) cancel, valid licence
select pg_temp.mk(341, 'on_duty', pg_temp.d(100)); select pg_temp.mkco(702, 341, -1, 0); select pg_temp.mkdo(703, 341, 'swap_day_off', 0); select pg_temp.expire(341);   -- (a) cancel, enforce, expired licence
select pg_temp.mk(342, 'on_duty', pg_temp.d(100)); select pg_temp.mkco(704, 342, -1, 0); select pg_temp.mkdo(705, 342, 'swap_day_off', 0);   -- (a) undo-approval
select pg_temp.mk(343, 'on_duty', pg_temp.d(100)); select pg_temp.mkco(706, 343, -3, -1); select pg_temp.mkdo(707, 343, 'swap_day_off', 0);  -- (b) the consecutive request ended yesterday
select pg_temp.mk(344, 'on_duty', pg_temp.d(100)); select pg_temp.mkco(708, 344, -1, 0); select pg_temp.mkdo(709, 344, 'swap_day_off', 0);   -- (c) the consecutive request was cancelled
update public.guard_requests set status = 'cancelled' where id = pg_temp.q(708);
select is((select status from public.employees where id = pg_temp.g(340)), 'swap_day_off', '#2795 fixture: the guard is on the Tuesday swap on top of the Monday-Tuesday consecutive day-off');
select pg_temp.as_user('a8a8a8a8-0000-4000-8000-0000000000a1'); set local role authenticated;
insert into t_x values ('so_a', pg_temp.rv(701, 340, 'cancelled')::text), ('so_u', pg_temp.rv(705, 342, 'pending')::text),
  ('so_b', pg_temp.rv(707, 343, 'cancelled')::text), ('so_c', pg_temp.rv(709, 344, 'cancelled')::text);
reset role;
update public.licence_posting_settings set mode = 'enforce' where id;
select pg_temp.as_user('a8a8a8a8-0000-4000-8000-0000000000a1'); set local role authenticated;
insert into t_x values ('so_e', pg_temp.rv(703, 341, 'cancelled')::text);
reset role;
update public.licence_posting_settings set mode = 'report' where id;
select is((select (v::jsonb)->>'status' from t_x where k = 'so_a') || ':' || (select status from public.employees where id = pg_temp.g(340)) || ':' || (select status from public.guard_requests where id = pg_temp.q(701)),
  'restored:consecutive_day_off:cancelled', '#2795 (a): cancelling the swap returns the guard to the approved consecutive day-off that covers today, not to on_duty');
select is((select e.detachment_id::text from public.employees e where e.id = pg_temp.g(340)) || ':' || (pg_temp.mvof(701) is null)::text || ':' || (select status from public.guard_requests where id = pg_temp.q(700)),
  'd8d8d8d8-0000-4000-8000-000000000001:true:approved', '#2795 (a): the guard keeps their store, the swap''s movement is gone and the consecutive request is still approved');
select is((select (v::jsonb)->>'status' from t_x where k = 'so_e') || ':' || (select status from public.employees where id = pg_temp.g(341)),
  'restored:consecutive_day_off', '#2795 (a), enforce with an expired licence: the same cancel is restored to the day-off, not refused licence_unprovable (a day-off is not a return to duty)');
select is((select (v::jsonb)->>'status' from t_x where k = 'so_u') || ':' || (select status from public.employees where id = pg_temp.g(342)) || ':' || (select status from public.guard_requests where id = pg_temp.q(705)),
  'restored:consecutive_day_off:pending', '#2795 (a): undoing the swap''s approval returns the guard to the covering consecutive day-off too');
select is((select (v::jsonb)->>'status' from t_x where k = 'so_b') || ':' || (select status from public.employees where id = pg_temp.g(343)),
  'restored:on_duty', '#2795 (b): the consecutive request ended yesterday: unchanged, the guard goes on duty');
select is((select (v::jsonb)->>'status' from t_x where k = 'so_c') || ':' || (select status from public.employees where id = pg_temp.g(344)),
  'restored:on_duty', '#2795 (c): the consecutive request was cancelled: unchanged, the guard goes on duty');

-- Round 1 (R1-B2, R1-B3, R1-B1). Each names the failure it catches:
--  (d) R1-B2: the swap materialized FIRST and the covering consecutive day-off second (the nightly loop orders by start_date only): the guard is already on consecutive_day_off, the target
--      was refused because the status was not swap_day_off, and the cancel wrote on_duty over a leave that is still approved.
--  (e) R1-B3: a consecutive request with no end_date, today = start + 1: the nightly return keeps the guard on leave start..start+1 whatever the end_date says, the undo window read
--      COALESCE(end_date, start_date) and wrote on_duty on the second day.
--  (f) R1-B1: two back-to-back swaps and a consecutive request: cancelling the OLDER swap wrote consecutive_day_off over the status that belongs to the NEWER swap (still approved and applied).
select pg_temp.mk(345, 'on_duty', pg_temp.d(100)); select pg_temp.mkdo(710, 345, 'swap_day_off', 0); select pg_temp.mkco(711, 345, 0, 1);   -- (d) swap first, then the covering consecutive
select pg_temp.mk(346, 'on_duty', pg_temp.d(100)); select pg_temp.mkco(712, 346, -1, 0); select pg_temp.mkdo(713, 346, 'swap_day_off', 0);   -- (e) consecutive without an end date
update public.guard_requests set end_date = null where id = pg_temp.q(712);
select pg_temp.mk(347, 'on_duty', pg_temp.d(100)); select pg_temp.mkco(714, 347, -1, 0); select pg_temp.mkdo(715, 347, 'swap_day_off', -1); select pg_temp.mkdo(716, 347, 'swap_day_off', 0);   -- (f) older and newer swap
select is((select status from public.employees where id = pg_temp.g(345)) || ':' || (select status from public.employees where id = pg_temp.g(347)), 'consecutive_day_off:swap_day_off',
  '#2795 R1 fixtures: (d) the guard is already on the consecutive day-off, (f) he is on the status of the newer swap');
select pg_temp.as_user('a8a8a8a8-0000-4000-8000-0000000000a1'); set local role authenticated;
insert into t_x values ('so_d', pg_temp.rv(710, 345, 'cancelled')::text), ('so_e2', pg_temp.rv(713, 346, 'cancelled')::text), ('so_f', pg_temp.rv(715, 347, 'cancelled')::text);
reset role;
select is((select (v::jsonb)->>'status' from t_x where k = 'so_d') || ':' || (select status from public.employees where id = pg_temp.g(345)) || ':' || (select status from public.guard_requests where id = pg_temp.q(710)),
  'restored:consecutive_day_off:cancelled', '#2795 R1-B2: the consecutive day-off materialized after the swap: cancelling the swap leaves the guard on it, not on_duty');
select is((select (v::jsonb)->>'status' from t_x where k = 'so_e2') || ':' || (select status from public.employees where id = pg_temp.g(346)),
  'restored:consecutive_day_off', '#2795 R1-B3: a consecutive day-off with no end date still covers start + 1 (the nightly return waits for start + 2)');
select is((select (v::jsonb)->>'status' from t_x where k = 'so_f') || ':' || (select status from public.employees where id = pg_temp.g(347)) || ':' || (select status from public.guard_requests where id = pg_temp.q(715))
  || ':' || (select status from public.guard_requests where id = pg_temp.q(716)) || ':' || (pg_temp.mvof(716) is not null)::text,
  'restored:swap_day_off:cancelled:approved:true', '#2795 R1-B1: cancelling the older swap leaves the guard on the status of the newer swap, which stays approved with its movement');

-- Round 2 (R2-B2): a NEWER standalone swap movement (filed by hand, no request behind it) owns the status the same way a newer swap request does (licence_dayoff_owns_status with
-- p_with_movements; the nightly #2663 skip). Failure caught: cancelling the Monday swap read only requests linked by materialized_movement_id, found no newer owner and wrote
-- consecutive_day_off over the status of Tuesday's live standalone swap.
select pg_temp.mk(348, 'on_duty', pg_temp.d(100)); select pg_temp.mkco(717, 348, -1, 0); select pg_temp.mkdo(718, 348, 'swap_day_off', -1);   -- Monday swap request + covering consecutive
insert into public.guard_movement_reports (submitted_by, guard_id, detachment_id, movement_type, effective_date, expected_return, notes, review_status, applied_to_status)
values ('a8a8a8a8-0000-4000-8000-0000000000a3', pg_temp.g(348), 'd8d8d8d8-0000-4000-8000-000000000001', 'swap_day_off', pg_temp.d(0), pg_temp.d(0), null, 'acknowledged', true);   -- Tuesday standalone swap, applied
update public.employees set status = 'swap_day_off' where id = pg_temp.g(348);
select pg_temp.as_user('a8a8a8a8-0000-4000-8000-0000000000a1'); set local role authenticated;
insert into t_x values ('so_g', pg_temp.rv(718, 348, 'cancelled')::text);
reset role;
select is((select (v::jsonb)->>'status' from t_x where k = 'so_g') || ':' || (select status from public.employees where id = pg_temp.g(348)) || ':' || (select status from public.guard_requests where id = pg_temp.q(718)),
  'restored:swap_day_off:cancelled', '#2795 R2-B2: cancelling the Monday swap leaves the guard on the status of the newer standalone swap movement, not on the consecutive day-off');
select is((select count(*)::int from public.guard_movement_reports where guard_id = pg_temp.g(348) and movement_type = 'swap_day_off' and effective_date = pg_temp.d(0) and applied_to_status and review_status = 'acknowledged'), 1,
  '#2795 R2-B2: the standalone swap movement is untouched by the cancel');

-- Round 3 (R3-B1): a newer swap only owns the status while it is RUNNING today (the nightly #2663 skip reads effective_date <= today AND > yesterday; a swap request's own return is
-- the next night's). Failure caught: cancelling the Monday swap early on Wednesday, before the nightly return, kept swap_day_off because Tuesday's already-expired newer swap (a
-- standalone movement, or a materialized swap request) was "later than the request", although only the consecutive day-off (Tuesday-Wednesday) covers Wednesday.
select pg_temp.mk(349, 'on_duty', pg_temp.d(100)); select pg_temp.mkdo(719, 349, 'swap_day_off', -2); select pg_temp.mkco(720, 349, -1, 0);   -- Monday swap + Tue-Wed consecutive
insert into public.guard_movement_reports (submitted_by, guard_id, detachment_id, movement_type, effective_date, expected_return, notes, review_status, applied_to_status)
values ('a8a8a8a8-0000-4000-8000-0000000000a3', pg_temp.g(349), 'd8d8d8d8-0000-4000-8000-000000000001', 'swap_day_off', pg_temp.d(-1), pg_temp.d(-1), null, 'acknowledged', true);   -- Tuesday standalone swap, applied, expired today
update public.employees set status = 'swap_day_off' where id = pg_temp.g(349);
select pg_temp.mk(350, 'on_duty', pg_temp.d(100)); select pg_temp.mkdo(721, 350, 'swap_day_off', -2); select pg_temp.mkco(722, 350, -1, 0); select pg_temp.mkdo(723, 350, 'swap_day_off', -1);   -- Monday swap, Tue-Wed consecutive, newer Tuesday swap REQUEST
select pg_temp.as_user('a8a8a8a8-0000-4000-8000-0000000000a1'); set local role authenticated;
insert into t_x values ('so_h', pg_temp.rv(719, 349, 'cancelled')::text), ('so_i', pg_temp.rv(721, 350, 'cancelled')::text);
reset role;
select is((select (v::jsonb)->>'status' from t_x where k = 'so_h') || ':' || (select status from public.employees where id = pg_temp.g(349)) || ':' || (select status from public.guard_requests where id = pg_temp.q(719)),
  'restored:consecutive_day_off:cancelled', '#2795 R3-B1: a standalone swap that ended yesterday no longer owns the status: cancelling the older swap returns the guard to the consecutive day-off that covers today');
select is((select (v::jsonb)->>'status' from t_x where k = 'so_i') || ':' || (select status from public.employees where id = pg_temp.g(350)) || ':' || (select status from public.guard_requests where id = pg_temp.q(721)),
  'restored:consecutive_day_off:cancelled', '#2795 R3-B1: a newer swap REQUEST that ended yesterday no longer owns the status either');

-- #2964 (migration 20270124100000_newer_swap_keeps_status.sql): undoing an OLDER day-off request must not take the status of a NEWER swap that still runs today, with or without a
-- consecutive day-off behind it. Before, the newer-swap ownership test sat inside the "a covering consecutive request exists" EXISTS of gm_dayoff_restore_target, so without one the
-- helper answered NULL and the undo put the guard on duty; and the helper only accepted a swap_day_off request being undone, so a consecutive day-off's undo did the same.
-- Fixtures: guards 351-356, requests 724-734 (free on main: section 11 above ends at guard 350 / request 723). Mode 'report' except T2.
-- T1 (failure caught): Monday swap cancelled while Tuesday's swap is still approved and applied, NO consecutive request: the guard went on_duty (restored:on_duty) and lost Tuesday's day-off.
-- T2 (failure caught): the same in enforce with an expired licence: licence_grant_reversal_request read the undo as a return to duty with nothing to prove and refused it licence_unprovable.
-- T3 (failure caught): the NEWER owner is a standalone swap movement (no request behind it), no consecutive request: the movement arm of the owner test was unreachable, on_duty.
-- T4 (allow/deny edge, failure caught): an over-broad fix that treats ANY later swap as owner: a newer swap that ENDED yesterday owns nothing (R3-B1 again, without a consecutive request): on_duty.
-- T5 (failure caught): undoing the older CONSECUTIVE day-off while a newer swap runs today: the helper only accepted a swap request being undone and answered NULL: on_duty.
select pg_temp.mk(351, 'on_duty', pg_temp.d(100)); select pg_temp.mkdo(724, 351, 'swap_day_off', -1); select pg_temp.mkdo(725, 351, 'swap_day_off', 0);   -- T1
select pg_temp.mk(352, 'on_duty', pg_temp.d(100)); select pg_temp.mkdo(726, 352, 'swap_day_off', -1); select pg_temp.mkdo(727, 352, 'swap_day_off', 0); select pg_temp.expire(352);   -- T2
select pg_temp.mk(353, 'on_duty', pg_temp.d(100)); select pg_temp.mkdo(728, 353, 'swap_day_off', -1);   -- T3: the newer swap is a standalone movement, inserted below
insert into public.guard_movement_reports (submitted_by, guard_id, detachment_id, movement_type, effective_date, expected_return, notes, review_status, applied_to_status)
values ('a8a8a8a8-0000-4000-8000-0000000000a3', pg_temp.g(353), 'd8d8d8d8-0000-4000-8000-000000000001', 'swap_day_off', pg_temp.d(0), pg_temp.d(0), null, 'acknowledged', true);
update public.employees set status = 'swap_day_off' where id = pg_temp.g(353);
select pg_temp.mk(354, 'on_duty', pg_temp.d(100)); select pg_temp.mkdo(729, 354, 'swap_day_off', -2); select pg_temp.mkdo(730, 354, 'swap_day_off', -1);   -- T4: the newer swap ended yesterday
select pg_temp.mk(355, 'on_duty', pg_temp.d(100)); select pg_temp.mkco(731, 355, -1, 0); select pg_temp.mkdo(732, 355, 'swap_day_off', 0);   -- T5: older consecutive, newer swap today
select is((select status from public.employees where id = pg_temp.g(351)) || ':' || (select status from public.employees where id = pg_temp.g(355)), 'swap_day_off:swap_day_off',
  '#2964 fixtures: the guards sit on the status of the newer swap');
select pg_temp.as_user('a8a8a8a8-0000-4000-8000-0000000000a1'); set local role authenticated;
insert into t_x values ('ns_1', pg_temp.rv(724, 351, 'cancelled')::text), ('ns_3', pg_temp.rv(728, 353, 'cancelled')::text), ('ns_4', pg_temp.rv(729, 354, 'cancelled')::text),
  ('ns_5', pg_temp.rv(731, 355, 'cancelled')::text);
reset role;
update public.licence_posting_settings set mode = 'enforce' where id;
select pg_temp.as_user('a8a8a8a8-0000-4000-8000-0000000000a1'); set local role authenticated;
insert into t_x values ('ns_2', pg_temp.rv(726, 352, 'cancelled')::text);
reset role;
update public.licence_posting_settings set mode = 'report' where id;
select is((select (v::jsonb)->>'status' from t_x where k = 'ns_1') || ':' || (select status from public.employees where id = pg_temp.g(351)) || ':' || (select status from public.guard_requests where id = pg_temp.q(724)),
  'restored:swap_day_off:cancelled', '#2964 T1: cancelling the Monday swap leaves the guard on the status of Tuesday''s still-approved swap although no consecutive day-off exists, not on_duty');
select is((select status from public.guard_requests where id = pg_temp.q(725)) || ':' || (pg_temp.mvof(725) is not null)::text || ':' || (pg_temp.mvof(724) is null)::text,
  'approved:true:true', '#2964 T1: the newer swap stays approved with its movement and the cancelled swap''s movement is gone');
select is((select (v::jsonb)->>'status' from t_x where k = 'ns_2') || ':' || (select status from public.employees where id = pg_temp.g(352)),
  'restored:swap_day_off', '#2964 T2: enforce with an expired licence: the same cancel is restored to the newer swap''s day-off, not refused licence_unprovable');
select is((select (v::jsonb)->>'status' from t_x where k = 'ns_3') || ':' || (select status from public.employees where id = pg_temp.g(353)) || ':' || (select status from public.guard_requests where id = pg_temp.q(728)),
  'restored:swap_day_off:cancelled', '#2964 T3: a newer standalone swap movement owns the status without any consecutive request behind it');
select is((select (v::jsonb)->>'status' from t_x where k = 'ns_4') || ':' || (select status from public.employees where id = pg_temp.g(354)),
  'restored:on_duty', '#2964 T4: a newer swap that ended yesterday owns nothing: cancelling the older swap still puts the guard on duty');
select is((select (v::jsonb)->>'status' from t_x where k = 'ns_5') || ':' || (select status from public.employees where id = pg_temp.g(355)) || ':' || (select status from public.guard_requests where id = pg_temp.q(731)),
  'restored:swap_day_off:cancelled', '#2964 T5: cancelling the older consecutive day-off leaves the guard on the status of the newer swap that runs today, not on_duty');
select is((select status from public.guard_requests where id = pg_temp.q(732)) || ':' || (pg_temp.mvof(732) is not null)::text || ':' || (pg_temp.mvof(731) is null)::text,
  'approved:true:true', '#2964 T5: the newer swap stays approved with its movement and the cancelled consecutive request''s movement is gone');

-- T6 (#2964, owner decision 2026-12-05: the #2795 rule extended to the undo of a consecutive day-off). Guard 356: an OLDER consecutive day-off (733, yesterday-today) still covers today and a NEWER
-- one (734, today-tomorrow) is cancelled. Failure caught: the helper only accepted a swap_day_off request being undone, so cancelling the newer consecutive request answered NULL and put the guard on_duty
-- although the older consecutive day-off is still approved, materialized and covers today.
select pg_temp.mk(356, 'on_duty', pg_temp.d(100)); select pg_temp.mkco(733, 356, -1, 0); select pg_temp.mkco(734, 356, 0, 1);
select pg_temp.as_user('a8a8a8a8-0000-4000-8000-0000000000a1'); set local role authenticated;
insert into t_x values ('ns_6', pg_temp.rv(734, 356, 'cancelled')::text);
reset role;
select is((select (v::jsonb)->>'status' from t_x where k = 'ns_6') || ':' || (select status from public.employees where id = pg_temp.g(356)) || ':' || (select status from public.guard_requests where id = pg_temp.q(734)),
  'restored:consecutive_day_off:cancelled', '#2964 T6: cancelling the newer consecutive day-off keeps the guard on the older one that still covers today, not on_duty');
select is((select status from public.guard_requests where id = pg_temp.q(733)) || ':' || (pg_temp.mvof(733) is not null)::text || ':' || (pg_temp.mvof(734) is null)::text,
  'approved:true:true', '#2964 T6: the older consecutive request stays approved with its movement and the cancelled one''s movement is gone');

-- Round 1 of #3115 (R1-B2, R1-B4). Fixtures: guards 357-358, requests 735-736. Each names the failure it catches:
--  T7 (R1-B2): a consecutive day-off that STARTS today is cancelled while a standalone swap movement effective today (applied, live) is on the guard: the owner test read
--      smv.effective_date > s.start_date, which is false on the same day, so the helper answered NULL and the wrapper put the guard on duty while that swap stayed applied.
--  T8 (R1-B4, deny): a swap request whose OWN movement was corrected (re-dated) to today is cancelled: the movement was read as its own newer owner, the helper answered swap_day_off
--      and the wrapper then deleted that very movement, stranding the guard on swap_day_off with nothing approved behind it. It must go on duty.
select pg_temp.mk(357, 'on_duty', pg_temp.d(100)); select pg_temp.mkco(735, 357, 0, 1);   -- T7: consecutive day-off starting today
insert into public.guard_movement_reports (submitted_by, guard_id, detachment_id, movement_type, effective_date, expected_return, notes, review_status, applied_to_status)
values ('a8a8a8a8-0000-4000-8000-0000000000a3', pg_temp.g(357), 'd8d8d8d8-0000-4000-8000-000000000001', 'swap_day_off', pg_temp.d(0), pg_temp.d(0), null, 'acknowledged', true);   -- standalone swap, today
update public.employees set status = 'swap_day_off' where id = pg_temp.g(357);
select pg_temp.mk(358, 'on_duty', pg_temp.d(100)); select pg_temp.mkdo(736, 358, 'swap_day_off', -1);   -- T8: the swap request's own movement ...
update public.guard_movement_reports set effective_date = pg_temp.d(0) where id = pg_temp.mvof(736);   -- ... corrected to today
update public.employees set status = 'swap_day_off' where id = pg_temp.g(358);
select pg_temp.as_user('a8a8a8a8-0000-4000-8000-0000000000a1'); set local role authenticated;
insert into t_x values ('ns_7', pg_temp.rv(735, 357, 'cancelled')::text), ('ns_8', pg_temp.rv(736, 358, 'cancelled')::text);
reset role;
select is((select (v::jsonb)->>'status' from t_x where k = 'ns_7') || ':' || (select status from public.employees where id = pg_temp.g(357)) || ':' || (select status from public.guard_requests where id = pg_temp.q(735)),
  'restored:swap_day_off:cancelled', '#3115 R1-B2: cancelling a consecutive day-off that starts today leaves the guard on the status of a standalone swap effective the same day, not on_duty');
select is((select (v::jsonb)->>'status' from t_x where k = 'ns_8') || ':' || (select status from public.employees where id = pg_temp.g(358)) || ':' || (pg_temp.mvof(736) is null)::text,
  'restored:on_duty:true', '#3115 R1-B4: a swap request''s own re-dated movement is not its own newer owner: cancelling it puts the guard on duty, not stranded on swap_day_off');

-- Round 2 of #3115 (R2-B1, R2-B2). Fixtures: guards 359-361, requests 737-739. The standalone-swap arm counts a movement only if it was applied AFTER the cancelled request's own movement
-- (applied_seq, stamped in insertion order, so each fixture's order is the order of its statements).
--  T9 (R2-B1): swap A (today) is undone to pending while an AWOL case references its movement: the movement is KEPT with the link cleared. Swap B (today) is then materialized and cancelled:
--      the kept movement of the pending request A was read as a standalone swap, so the guard stayed on swap_day_off with A pending and B cancelled. It must go on duty.
--  T10 (R2-B2): a standalone swap effective today was ended by a return to duty, then a swap request for today was materialized and cancelled: the earlier standalone movement won the owner
--      test (applied, live, effective today) and the cancel left the guard on swap_day_off although the guard was on duty before the request. It must go on duty.
select pg_temp.mk(359, 'on_duty', pg_temp.d(100)); select pg_temp.mkdo(737, 359, 'swap_day_off', 0);   -- T9: swap A, today
insert into t_x values ('kept737', pg_temp.mvof(737)::text);
select pg_temp.mk(361, 'on_duty', pg_temp.d(100));   -- a guard with no open AWOL case (130 already has one, from the undo85 fixture)
insert into public.awol_cases (employee_id, closing_movement_id) values (pg_temp.g(361), pg_temp.mvof(737));   -- (another guard's case, as in the undo85 fixture above) blocks the delete of A's movement
select pg_temp.as_user('a8a8a8a8-0000-4000-8000-0000000000a1'); set local role authenticated;
insert into t_x values ('ns_9a', pg_temp.rv(737, 359, 'pending')::text);
reset role;
select pg_temp.mkdo(738, 359, 'swap_day_off', 0);   -- swap B, today
select pg_temp.mk(360, 'on_duty', pg_temp.d(100));   -- T10
insert into public.guard_movement_reports (submitted_by, guard_id, detachment_id, movement_type, effective_date, expected_return, notes, review_status, applied_to_status)
values ('a8a8a8a8-0000-4000-8000-0000000000a3', pg_temp.g(360), 'd8d8d8d8-0000-4000-8000-000000000001', 'swap_day_off', pg_temp.d(0), pg_temp.d(0), null, 'acknowledged', true);   -- standalone swap, today
update public.employees set status = 'on_duty' where id = pg_temp.g(360);   -- ... ended by a return to duty
select pg_temp.mkdo(739, 360, 'swap_day_off', 0);   -- request for today, materialized after it
select pg_temp.as_user('a8a8a8a8-0000-4000-8000-0000000000a1'); set local role authenticated;
insert into t_x values ('ns_9', pg_temp.rv(738, 359, 'cancelled')::text), ('ns_10', pg_temp.rv(739, 360, 'cancelled')::text);
reset role;
select is((select (v::jsonb)->>'status' from t_x where k = 'ns_9') || ':' || (select status from public.employees where id = pg_temp.g(359)) || ':' || (select status from public.guard_requests where id = pg_temp.q(737))
  || ':' || (select status from public.guard_requests where id = pg_temp.q(738)),
  'restored:on_duty:pending:cancelled', '#3115 R2-B1: a movement kept by an undone (pending) request is not a standalone swap: cancelling the later swap puts the guard on duty, not on swap_day_off');
select is((select (v::jsonb)->>'status' from t_x where k = 'ns_10') || ':' || (select status from public.employees where id = pg_temp.g(360)) || ':' || (select status from public.guard_requests where id = pg_temp.q(739)),
  'restored:on_duty:cancelled', '#3115 R2-B2: a standalone swap applied BEFORE the cancelled request''s own movement and already ended does not reclaim the status: the guard goes on duty');

-- Round 3 of #3115 (R3-B1). Fixtures: guards 362-363, requests 740-742. "Newer" is the order of APPLICATION (applied_seq, as gm_commit_revert_checked), not the filing time (created_at):
--  T11 (R3-B1, deny): a standalone swap for today is FILED (created_at an hour ago, still pending), then a swap request for today is materialized, then the standalone swap is acknowledged
--      and applied. Cancelling the request read the standalone swap as older (earlier created_at) and put the guard on duty while that swap is applied and runs today. It must keep swap_day_off.
--  T12 (R3-B1): two swaps for today materialized in one transaction (one now(), equal created_at); the one with the GREATER id was applied first and is cancelled. The sibling is not covered by
--      the request arm (its id is smaller) and the strict created_at compare dropped it too: on_duty while the sibling stays approved and applied. It must keep swap_day_off.
select pg_temp.mk(362, 'on_duty', pg_temp.d(100));   -- T11
insert into public.guard_movement_reports (submitted_by, guard_id, detachment_id, movement_type, effective_date, expected_return, notes, review_status, applied_to_status, created_at)
values ('a8a8a8a8-0000-4000-8000-0000000000a3', pg_temp.g(362), 'd8d8d8d8-0000-4000-8000-000000000001', 'swap_day_off', pg_temp.d(0), pg_temp.d(0), null, 'pending', false, now() - interval '1 hour');   -- standalone swap, filed first
select pg_temp.mkdo(740, 362, 'swap_day_off', 0);   -- the request for today, materialized after it was filed
update public.guard_movement_reports set review_status = 'acknowledged', applied_to_status = true
 where guard_id = pg_temp.g(362) and movement_type = 'swap_day_off' and review_status = 'pending';   -- ... and the standalone swap applied last
select pg_temp.mk(363, 'on_duty', pg_temp.d(100));   -- T12
select pg_temp.mkdo(742, 363, 'swap_day_off', 0);   -- greater id, applied first
select pg_temp.mkdo(741, 363, 'swap_day_off', 0);   -- smaller id, applied second, same transaction
select pg_temp.as_user('a8a8a8a8-0000-4000-8000-0000000000a1'); set local role authenticated;
insert into t_x values ('ns_11', pg_temp.rv(740, 362, 'cancelled')::text), ('ns_12', pg_temp.rv(742, 363, 'cancelled')::text);
reset role;
select is((select (v::jsonb)->>'status' from t_x where k = 'ns_11') || ':' || (select status from public.employees where id = pg_temp.g(362)) || ':' || (select status from public.guard_requests where id = pg_temp.q(740)),
  'restored:swap_day_off:cancelled', '#3115 R3-B1: a standalone swap filed before the cancelled request''s movement but applied after it still owns the status: the guard stays on swap_day_off, not on duty');
select is((select (v::jsonb)->>'status' from t_x where k = 'ns_12') || ':' || (select status from public.employees where id = pg_temp.g(363)) || ':' || (select status from public.guard_requests where id = pg_temp.q(741)),
  'restored:swap_day_off:approved', '#3115 R3-B1: two swaps materialized in one transaction (equal created_at): cancelling the one applied first leaves the guard on the sibling''s swap_day_off');

-- Round 4 of #3115 (R4-B1 and its mirror). Fixtures: guards 364-366, requests 743-746. Ownership is decided by a still-approved request standing behind the movement, not by apply order among same-day swaps:
--  T13 (R4-B1, deny): swaps 744 then 743 (smaller id, applied second) for today materialized in one transaction; an AWOL case references 743's movement; 743 is undone to pending (the movement is KEPT,
--      the link cleared; 744 is still approved so the guard stays on swap_day_off); then 744 is cancelled. The kept movement (applied last, unlinked, effective today) was read as a standalone swap,
--      so the guard stayed on swap_day_off with 743 pending and 744 cancelled. It must go on duty.
--  T14 (R4-B1 mirror, allow): swaps 745 (applied first) and 746 (greater id, applied second) for today; 746 is cancelled. The sibling's movement was applied BEFORE 746's, so the apply-order test
--      dropped it and the guard went on duty while 745 is still approved, applied and running today. It must keep swap_day_off.
select pg_temp.mk(364, 'on_duty', pg_temp.d(100)); select pg_temp.mkdo(744, 364, 'swap_day_off', 0); select pg_temp.mkdo(743, 364, 'swap_day_off', 0);   -- T13: greater id applied first
select pg_temp.mk(366, 'on_duty', pg_temp.d(100));   -- a guard with no open AWOL case, whose case blocks the delete of 743's movement
insert into public.awol_cases (employee_id, closing_movement_id) values (pg_temp.g(366), pg_temp.mvof(743));
select pg_temp.as_user('a8a8a8a8-0000-4000-8000-0000000000a1'); set local role authenticated;
insert into t_x values ('ns_13a', pg_temp.rv(743, 364, 'pending')::text);
reset role;
select pg_temp.mk(365, 'on_duty', pg_temp.d(100)); select pg_temp.mkdo(745, 365, 'swap_day_off', 0); select pg_temp.mkdo(746, 365, 'swap_day_off', 0);   -- T14: smaller id applied first
select pg_temp.as_user('a8a8a8a8-0000-4000-8000-0000000000a1'); set local role authenticated;
insert into t_x values ('ns_13', pg_temp.rv(744, 364, 'cancelled')::text), ('ns_14', pg_temp.rv(746, 365, 'cancelled')::text);
reset role;
select is((select (v::jsonb)->>'status' from t_x where k = 'ns_13') || ':' || (select status from public.employees where id = pg_temp.g(364)) || ':' || (select status from public.guard_requests where id = pg_temp.q(743))
  || ':' || (select status from public.guard_requests where id = pg_temp.q(744)),
  'restored:on_duty:pending:cancelled', '#3115 R4-B1: a movement kept by an undone (pending) request applied AFTER the cancelled swap''s own movement is not a standalone swap: the guard goes on duty, not swap_day_off');
select is((select (v::jsonb)->>'status' from t_x where k = 'ns_14') || ':' || (select status from public.employees where id = pg_temp.g(365)) || ':' || (select status from public.guard_requests where id = pg_temp.q(745)),
  'restored:swap_day_off:approved', '#3115 R4-B1 mirror: cancelling the swap applied second leaves the guard on swap_day_off while the sibling applied first is still approved and running today');

-- Round 5 of #3115 (R5-B1, R5-B2, R5-F1). Fixtures: guards 367-371, requests 747-752. The "undone request kept this movement" test must be about THAT movement:
--  T15 (R5-B1, allow): a standalone swap for today is filed (pending); request 747 for today is materialized and CANCELLED (its movement is deleted, nothing is kept); request 748 is materialized;
--      the standalone swap is applied; 748 is cancelled. 747's audit row (approved -> cancelled, after the standalone swap was filed, same dates) excluded the standalone swap as "an undone request's kept
--      movement" and the guard went on duty although that swap was applied last and runs today. Only an undo TO PENDING keeps a movement, so a cancel never counts. It must keep swap_day_off.
--  T16 (R5-B2, deny): T13's sequence (743 undone to pending keeps its movement, then the sibling is cancelled) with the kept movement's expected return EDITED in between. The match against the
--      movement's current dates failed after the edit, the kept movement read as standalone and the guard stayed on swap_day_off with one request pending and the other cancelled. It must go on duty.
--  T17 (R5-F1, allow): request 751 (today) is cancelled while a standalone swap applied after its movement runs today; a supervisor files a pending swap request for the same dates and inserts an audit row
--      (approved -> pending) for it directly (policy actor_scoped_insert lets the filer write one). That forged row excluded the standalone swap, so the guard went on duty. It must keep swap_day_off.
select pg_temp.mk(367, 'on_duty', pg_temp.d(100));   -- T15
insert into public.guard_movement_reports (submitted_by, guard_id, detachment_id, movement_type, effective_date, expected_return, notes, review_status, applied_to_status, created_at)
values ('a8a8a8a8-0000-4000-8000-0000000000a3', pg_temp.g(367), 'd8d8d8d8-0000-4000-8000-000000000001', 'swap_day_off', pg_temp.d(0), pg_temp.d(0), null, 'pending', false, now() - interval '1 hour');   -- standalone swap, filed first
select pg_temp.mkdo(747, 367, 'swap_day_off', 0);
select pg_temp.as_user('a8a8a8a8-0000-4000-8000-0000000000a1'); set local role authenticated;
insert into t_x values ('ns_15a', pg_temp.rv(747, 367, 'cancelled')::text);
reset role;
select pg_temp.mkdo(748, 367, 'swap_day_off', 0);
update public.guard_movement_reports set review_status = 'acknowledged', applied_to_status = true
 where guard_id = pg_temp.g(367) and movement_type = 'swap_day_off' and review_status = 'pending';   -- the standalone swap applied last
select pg_temp.mk(368, 'on_duty', pg_temp.d(100)); select pg_temp.mkdo(750, 368, 'swap_day_off', 0); select pg_temp.mkdo(749, 368, 'swap_day_off', 0);   -- T16
select pg_temp.mk(370, 'on_duty', pg_temp.d(100));   -- a guard with no open AWOL case, whose case blocks the delete of 749's movement
insert into public.awol_cases (employee_id, closing_movement_id) values (pg_temp.g(370), pg_temp.mvof(749));
insert into t_x values ('kept749', pg_temp.mvof(749)::text);
select pg_temp.as_user('a8a8a8a8-0000-4000-8000-0000000000a1'); set local role authenticated;
insert into t_x values ('ns_16a', pg_temp.rv(749, 368, 'pending')::text);
reset role;
update public.guard_movement_reports set expected_return = pg_temp.d(1) where id = (select v::uuid from t_x where k = 'kept749');   -- the kept movement's return date edited
select pg_temp.mk(371, 'on_duty', pg_temp.d(100)); select pg_temp.mkdo(751, 371, 'swap_day_off', 0);   -- T17
insert into public.guard_movement_reports (submitted_by, guard_id, detachment_id, movement_type, effective_date, expected_return, notes, review_status, applied_to_status)
values ('a8a8a8a8-0000-4000-8000-0000000000a3', pg_temp.g(371), 'd8d8d8d8-0000-4000-8000-000000000001', 'swap_day_off', pg_temp.d(0), pg_temp.d(0), null, 'acknowledged', true);   -- standalone swap, applied after 751's movement
insert into public.guard_requests (id, request_type, status, subject_guard_id, filing_supervisor_id, detachment_id, start_date, end_date, date_submitted)
values (pg_temp.q(752), 'swap_day_off', 'pending', pg_temp.g(371), 'a8a8a8a8-0000-4000-8000-0000000000a3', 'd8d8d8d8-0000-4000-8000-000000000001', pg_temp.d(0), pg_temp.d(0), pg_temp.d(-3));
insert into public.guard_request_audit (request_id, from_status, to_status, actor_id, actor_role, reason)
values (pg_temp.q(752), 'approved', 'pending', 'a8a8a8a8-0000-4000-8000-0000000000a3', 'supervisor', 'pgtap: a filer-written row');
select pg_temp.as_user('a8a8a8a8-0000-4000-8000-0000000000a1'); set local role authenticated;
insert into t_x values ('ns_15', pg_temp.rv(748, 367, 'cancelled')::text), ('ns_16', pg_temp.rv(750, 368, 'cancelled')::text), ('ns_17', pg_temp.rv(751, 371, 'cancelled')::text);
reset role;
select is((select (v::jsonb)->>'status' from t_x where k = 'ns_15') || ':' || (select status from public.employees where id = pg_temp.g(367)) || ':' || (select status from public.guard_requests where id = pg_temp.q(748)),
  'restored:swap_day_off:cancelled', '#3115 R5-B1: an unrelated request''s cancel (its movement deleted) does not disqualify a standalone swap applied later: the guard stays on swap_day_off');
select is((select (v::jsonb)->>'status' from t_x where k = 'ns_16') || ':' || (select status from public.employees where id = pg_temp.g(368)) || ':' || (select status from public.guard_requests where id = pg_temp.q(749))
  || ':' || (select status from public.guard_requests where id = pg_temp.q(750)),
  'restored:on_duty:pending:cancelled', '#3115 R5-B2: a kept movement whose return date was edited after the undo is still the undone request''s: the guard goes on duty, not swap_day_off');
select is((select (v::jsonb)->>'status' from t_x where k = 'ns_17') || ':' || (select status from public.employees where id = pg_temp.g(371)) || ':' || (select status from public.guard_requests where id = pg_temp.q(751)),
  'restored:swap_day_off:cancelled', '#3115 R5-F1: an audit row a supervisor wrote directly is not an undo: the standalone swap that runs today still owns the status');

-- Round 7 of #3115 (plan v2.2): the movement a request made is RECORDED when it is created (guard_request_materialized_movements, written by a trigger on guard_request_postings), so no
-- date, time or audit-row guess decides whether an unlinked movement is a standalone swap. Fixtures: guards 372-389 and 391, requests 753-772, users a6 / a7 (T26). Mode 'report'.
-- ORDER: the behaviour assertions (T18-T20, T22 and T23 outcomes, T24, T28) name no new table, so on the R5 helper they run to the end and show their reds; everything that names the
-- record table (T21, the record checks of T22 / T23, T25, T26, T27) and T29 follows. In replica mode a fixture only UPDATEs applied_seq (the record trigger and the movement cascade are off there).
update public.licence_posting_settings set mode = 'report' where id;
select pg_temp.setcl('');
create function pg_temp.try_j(p_sql text) returns text language plpgsql as $f$
declare r text;
begin execute p_sql into r; return r;
exception when others then return 'ERR:' || sqlstate; end $f$;
create function pg_temp.try_dml(p_sql text) returns text language plpgsql as $f$
declare n bigint;
begin execute p_sql; get diagnostics n = row_count; return 'ok:' || n;
exception when others then return 'ERR:' || sqlstate; end $f$;
-- a standalone swap movement of guard p_gd for today, applied (no request behind it); p_id lets a fixture re-create a deleted movement under its old id
create function pg_temp.mksa(p_gd int, p_id uuid default gen_random_uuid()) returns uuid language sql as $f$
  insert into public.guard_movement_reports (id, submitted_by, guard_id, detachment_id, movement_type, effective_date, expected_return, notes, review_status, applied_to_status)
  values (p_id, 'a8a8a8a8-0000-4000-8000-0000000000a3', pg_temp.g(p_gd), 'd8d8d8d8-0000-4000-8000-000000000001', 'swap_day_off', pg_temp.d(0), pg_temp.d(0), null, 'acknowledged', true) returning id $f$;
-- an approved swap request for today with NO end date, materialized by the system (its movement carries expected_return NULL)
create function pg_temp.mkdo_open(p_rq int, p_gd int) returns void language plpgsql as $f$
begin
  insert into public.guard_requests (id, request_type, status, subject_guard_id, filing_supervisor_id, detachment_id, start_date, end_date, date_submitted, approved_by, approved_at)
  values (pg_temp.q(p_rq), 'swap_day_off', 'approved', pg_temp.g(p_gd), 'a8a8a8a8-0000-4000-8000-0000000000a3', 'd8d8d8d8-0000-4000-8000-000000000001', pg_temp.d(0), null, pg_temp.d(-3),
          'a8a8a8a8-0000-4000-8000-0000000000a1', now());
  perform public.materialize_one_request(pg_temp.q(p_rq), 'cron');
end $f$;

-- ---- behaviour assertions (no new table named) --------------------------------------------------------------------------------------------------------
-- T18 (R6-B1, allow). Failure caught: B (a swap request) is undone to pending with NO foreign-key holder, so its movement is deleted; R5 read B's admin audit row as proof that the standalone swap
-- applied after both was B's kept movement and put the guard on duty. Swaps A (753) and B (754) for today, a standalone swap applied after both, B undone, then A cancelled: the guard keeps swap_day_off.
select pg_temp.mk(372, 'on_duty', pg_temp.d(100)); select pg_temp.mkdo(753, 372, 'swap_day_off', 0); select pg_temp.mkdo(754, 372, 'swap_day_off', 0);
select pg_temp.mksa(372);
select pg_temp.as_user('a8a8a8a8-0000-4000-8000-0000000000a1'); set local role authenticated;
insert into t_x values ('r7_18a', pg_temp.rv(754, 372, 'pending')::text);
insert into t_x values ('r7_18', pg_temp.rv(753, 372, 'cancelled')::text);
reset role;
select is((select (v::jsonb)->>'status' from t_x where k = 'r7_18') || ':' || (select status from public.employees where id = pg_temp.g(372)) || ':' || (select status from public.guard_requests where id = pg_temp.q(753))
  || ':' || (select status from public.guard_requests where id = pg_temp.q(754)) || ':' || (pg_temp.mvof(754) is null)::text,
  'restored:swap_day_off:cancelled:pending:true', '#3115 R6-B1: an undone request whose movement was DELETED proves nothing about a standalone swap applied after it: cancelling the sibling leaves the guard on swap_day_off');

-- T19 (R6-B2, deny). Failure caught: T16's sequence (the request undone to pending keeps its movement), then the filer re-dates the pending request through the pending-edit path; R5 matched the movement
-- to the request by dates, stopped matching and read the kept movement as standalone: the guard stayed on swap_day_off with one request pending and the other cancelled. The kept request (756) is applied last.
select pg_temp.mk(373, 'on_duty', pg_temp.d(100)); select pg_temp.mkdo(755, 373, 'swap_day_off', 0); select pg_temp.mkdo(756, 373, 'swap_day_off', 0);
select pg_temp.mk(374, 'on_duty', pg_temp.d(100));   -- a guard with no open AWOL case, whose case blocks the delete of 756's movement
insert into public.awol_cases (employee_id, closing_movement_id) values (pg_temp.g(374), pg_temp.mvof(756));
select pg_temp.as_user('a8a8a8a8-0000-4000-8000-0000000000a1'); set local role authenticated;
insert into t_x values ('r7_19a', pg_temp.rv(756, 373, 'pending')::text);
reset role;
insert into t_x select 'snap756', jsonb_build_object('start_date', r.start_date, 'end_date', r.end_date, 'reason', r.reason)::text from public.guard_requests r where r.id = pg_temp.q(756);
select pg_temp.as_user('a8a8a8a8-0000-4000-8000-0000000000a3'); set local role authenticated;   -- the filing supervisor
insert into t_x values ('r7_19e', pg_temp.try_j(format($q$select public.guard_request_transition(%L, 'pending', %L::jsonb, '{"actor_role":"supervisor","reason":"pgtap edit"}'::jsonb, %L::jsonb)->>'status'$q$,
  pg_temp.q(756), jsonb_build_object('start_date', pg_temp.d(5), 'end_date', pg_temp.d(5))::text,
  (select v from t_x where k = 'snap756'))));
reset role;
select pg_temp.as_user('a8a8a8a8-0000-4000-8000-0000000000a1'); set local role authenticated;
insert into t_x values ('r7_19', pg_temp.rv(755, 373, 'cancelled')::text);
reset role;
select is((select v from t_x where k = 'r7_19e') || ':' || (select (r.start_date = pg_temp.d(5))::text from public.guard_requests r where r.id = pg_temp.q(756)), 'ok:true',
  '#3115 R6-B2 fixture: the filer re-dated the pending request to a future day through the pending-edit RPC');
select is((select (v::jsonb)->>'status' from t_x where k = 'r7_19') || ':' || (select status from public.employees where id = pg_temp.g(373)) || ':' || (select status from public.guard_requests where id = pg_temp.q(756))
  || ':' || (select status from public.guard_requests where id = pg_temp.q(755)),
  'restored:on_duty:pending:cancelled', '#3115 R6-B2: a kept movement of a request re-dated after the undo is still that request''s: the guard goes on duty, not swap_day_off');

-- T20 (R6-B3, deny). Failure caught: a swap request with end_date NULL (its movement expected_return NULL) undone to pending keeps the movement; the movement's return date is then edited to tomorrow; R5 compared
-- the dates and read the kept movement as standalone, so the guard stayed on swap_day_off. The kept request (758) is applied last.
select pg_temp.mk(375, 'on_duty', pg_temp.d(100)); select pg_temp.mkdo(757, 375, 'swap_day_off', 0); select pg_temp.mkdo_open(758, 375);
select pg_temp.mk(376, 'on_duty', pg_temp.d(100));
insert into t_x values ('kept758', pg_temp.mvof(758)::text);
insert into public.awol_cases (employee_id, closing_movement_id) values (pg_temp.g(376), pg_temp.mvof(758));
select pg_temp.as_user('a8a8a8a8-0000-4000-8000-0000000000a1'); set local role authenticated;
insert into t_x values ('r7_20a', pg_temp.rv(758, 375, 'pending')::text);
reset role;
update public.guard_movement_reports set expected_return = pg_temp.d(1) where id = (select v::uuid from t_x where k = 'kept758');
select pg_temp.as_user('a8a8a8a8-0000-4000-8000-0000000000a1'); set local role authenticated;
insert into t_x values ('r7_20', pg_temp.rv(757, 375, 'cancelled')::text);
reset role;
select is((select (v::jsonb)->>'status' from t_x where k = 'r7_20') || ':' || (select status from public.employees where id = pg_temp.g(375)) || ':' || (select status from public.guard_requests where id = pg_temp.q(758))
  || ':' || (select status from public.guard_requests where id = pg_temp.q(757)),
  'restored:on_duty:pending:cancelled', '#3115 R6-B3: a kept movement of a request with no end date whose return date was edited is still that request''s: the guard goes on duty');

-- T22 outcome (Codex P1-1, deny). Failure caught: an editor pointing a pending request's link at a standalone swap by mistake and then clearing it (the correction) must not turn that swap into "a request's
-- movement": it still owns the status when swap A (759) is cancelled (v1 recorded a link change and sent the guard on duty). The record check follows in the table block.
select pg_temp.mk(377, 'on_duty', pg_temp.d(100)); select pg_temp.mkdo(759, 377, 'swap_day_off', 0);
insert into t_x select 'sa22', pg_temp.mksa(377)::text;
insert into public.guard_requests (id, request_type, status, subject_guard_id, filing_supervisor_id, detachment_id, start_date, end_date, date_submitted)
values (pg_temp.q(760), 'swap_day_off', 'pending', pg_temp.g(377), 'a8a8a8a8-0000-4000-8000-0000000000a3', 'd8d8d8d8-0000-4000-8000-000000000001', pg_temp.d(0), pg_temp.d(0), pg_temp.d(-3));
select pg_temp.as_user('a8a8a8a8-0000-4000-8000-0000000000a1'); set local role authenticated;
insert into t_x values ('r7_22l', pg_temp.try_dml(format('update public.guard_requests set materialized_movement_id = %L where id = %L', (select v::uuid from t_x where k = 'sa22'), pg_temp.q(760))));
insert into t_x values ('r7_22u', pg_temp.try_dml(format('update public.guard_requests set materialized_movement_id = null where id = %L', pg_temp.q(760))));
reset role;
-- #2900 PR 4 (file B, G5): a session role can no longer set or change the link, so the editor's set is refused (42501; its clear of an already-NULL link changes nothing and passes); the owner path (a service-role / owner writer) does the set and
-- the clear that this case is about, and the guarantee below (nothing is recorded for the standalone swap, it still owns the status) is asserted for that path
insert into t_x values ('r7_22ol', pg_temp.try_dml(format('update public.guard_requests set materialized_movement_id = %L where id = %L', (select v::uuid from t_x where k = 'sa22'), pg_temp.q(760))));
insert into t_x values ('r7_22ou', pg_temp.try_dml(format('update public.guard_requests set materialized_movement_id = null where id = %L', pg_temp.q(760))));
select pg_temp.as_user('a8a8a8a8-0000-4000-8000-0000000000a1'); set local role authenticated;
insert into t_x values ('r7_22', pg_temp.rv(759, 377, 'cancelled')::text);
reset role;
select is((select v from t_x where k = 'r7_22l') || ',' || (select v from t_x where k = 'r7_22u') || ',' || (select v from t_x where k = 'r7_22ol') || ',' || (select v from t_x where k = 'r7_22ou'), 'ERR:42501,ok:1,ok:1,ok:1',
  '#3115 T22 fixture: the Deployment editor can no longer set the pending request''s link (42501, #2900 PR 4; its clear of a link that is already NULL is a no-op the guard lets through); the owner path set it to the standalone swap and cleared it again');
select is((select (v::jsonb)->>'status' from t_x where k = 'r7_22') || ':' || (select status from public.employees where id = pg_temp.g(377)) || ':' || (select status from public.guard_requests where id = pg_temp.q(759)),
  'restored:swap_day_off:cancelled', '#3115 Codex P1-1: a link set and cleared by an editor does not hide a real standalone swap: cancelling swap A leaves the guard on swap_day_off');

-- T23 outcome (Codex P1-2, deny). Failure caught: swaps B1 (761) then B2 (762); an AWOL case holds B2's movement; the editor cancels B2 (movement KEPT, link kept), then DELETES request B2, then cancels B1. R5 read the
-- orphaned movement as standalone and applied after B1's, so the guard stayed on swap_day_off with no approved request. The record check (it still names B2) follows in the table block.
select pg_temp.mk(378, 'on_duty', pg_temp.d(100)); select pg_temp.mkdo(761, 378, 'swap_day_off', 0); select pg_temp.mkdo(762, 378, 'swap_day_off', 0);
select pg_temp.mk(379, 'on_duty', pg_temp.d(100));
insert into t_x values ('kept762', pg_temp.mvof(762)::text);
insert into public.awol_cases (employee_id, closing_movement_id) values (pg_temp.g(379), pg_temp.mvof(762));
select pg_temp.as_user('a8a8a8a8-0000-4000-8000-0000000000a1'); set local role authenticated;
insert into t_x values ('r7_23a', pg_temp.rv(762, 378, 'cancelled')::text);
reset role;
-- #3315: a session can no longer delete a linked request whose movement is in force (a cancelled one that kept its movement included), so the delete this case is about runs as the owner (the system path: FK cascades, the detachment merge)
insert into t_x values ('r7_23d', pg_temp.try_dml(format('delete from public.guard_requests where id = %L', pg_temp.q(762))));
select pg_temp.as_user('a8a8a8a8-0000-4000-8000-0000000000a1'); set local role authenticated;
insert into t_x values ('r7_23', pg_temp.rv(761, 378, 'cancelled')::text);
reset role;
select is((select (v::jsonb)->>'status' || ':' || ((v::jsonb) ? 'movement_kept')::text from t_x where k = 'r7_23a') || ':' || (select v from t_x where k = 'r7_23d'), 'restored:true:ok:1',
  '#3115 T23 fixture: the editor cancelled B2 (movement kept by the AWOL case) and then the request was deleted (by the owner since #3315)');
select is((select (v::jsonb)->>'status' from t_x where k = 'r7_23') || ':' || (select status from public.employees where id = pg_temp.g(378)) || ':' || (select status from public.guard_requests where id = pg_temp.q(761)),
  'restored:on_duty:cancelled', '#3115 Codex P1-2: the movement of a deleted cancelled request is still no standalone swap: cancelling B1 puts the guard on duty');

-- T24 (Codex P1-3, both orientations through the restore RPC; fixture technique of gm_commit_transition.test.sql #2703: applied_seq = NULL as the owner with the triggers off).
-- (a) allow. Failure caught: the cancelled request's own movement is unstamped (legacy) with a LATER audit apply time than a stamped standalone swap that really applied after it; R5 fell back to timestamps and
-- sent the guard on duty. A stamped application necessarily follows an unstamped one.
select pg_temp.mk(380, 'on_duty', pg_temp.d(100)); select pg_temp.mkdo(763, 380, 'swap_day_off', 0);
insert into t_x select 'sa24a', pg_temp.mksa(380)::text;
set local session_replication_role = replica;
update public.guard_movement_reports set applied_seq = null where id = pg_temp.mvof(763);
set local session_replication_role = origin;
update public.guard_movement_audit set changed_at = now() + interval '2 hours' where movement_id = pg_temp.mvof(763);
update public.guard_movement_audit set changed_at = now() + interval '1 hour' where movement_id = (select v::uuid from t_x where k = 'sa24a');
-- (b) deny. Failure caught: the standalone swap is the unstamped one with the later audit time and the request's own movement is stamped; R5 kept the guard on swap_day_off because the audit time said "newer".
select pg_temp.mk(381, 'on_duty', pg_temp.d(100)); select pg_temp.mkdo(764, 381, 'swap_day_off', 0);
insert into t_x select 'sa24b', pg_temp.mksa(381)::text;
set local session_replication_role = replica;
update public.guard_movement_reports set applied_seq = null where id = (select v::uuid from t_x where k = 'sa24b');
set local session_replication_role = origin;
update public.guard_movement_audit set changed_at = now() + interval '1 hour' where movement_id = pg_temp.mvof(764);
update public.guard_movement_audit set changed_at = now() + interval '2 hours' where movement_id = (select v::uuid from t_x where k = 'sa24b');
select pg_temp.as_user('a8a8a8a8-0000-4000-8000-0000000000a1'); set local role authenticated;
insert into t_x values ('r7_24a', pg_temp.rv(763, 380, 'cancelled')::text), ('r7_24b', pg_temp.rv(764, 381, 'cancelled')::text);
reset role;
select ok((select a.applied_seq is null and b.applied_seq is not null from public.guard_movement_reports a, public.guard_movement_reports b where a.id = (select v::uuid from t_x where k = 'sa24b') and b.id = (select v::uuid from t_x where k = 'sa24a')),
  '#3115 T24 fixtures: (b) the standalone swap carries no applied_seq, (a) the standalone swap does');
select ok((select (select count(*) from public.guard_movement_audit where movement_id = (select v::uuid from t_x where k = 'sa24a') and changed_at = now() + interval '1 hour') > 0
              and (select count(*) from public.guard_movement_audit where movement_id = (select v::uuid from t_x where k = 'sa24b') and changed_at = now() + interval '2 hours') > 0),
  '#3115 T24 fixtures: the audit times were set on the two standalone swaps');
select is((select (v::jsonb)->>'status' from t_x where k = 'r7_24a') || ':' || (select status from public.employees where id = pg_temp.g(380)) || ':' || (select status from public.guard_requests where id = pg_temp.q(763)),
  'restored:swap_day_off:cancelled', '#3115 Codex P1-3 (a): the cancelled request''s own movement is unstamped and the stamped standalone swap applied after it owns the status, whatever the audit times say');
select is((select (v::jsonb)->>'status' from t_x where k = 'r7_24b') || ':' || (select status from public.employees where id = pg_temp.g(381)) || ':' || (select status from public.guard_requests where id = pg_temp.q(764)),
  'restored:on_duty:cancelled', '#3115 Codex P1-3 (b): an unstamped standalone swap is older than the stamped movement of the cancelled request, whatever the audit times say: the guard goes on duty');

-- T28 (Fable P1, allow). Failure caught: a kept CANCEL keeps the link (swap B 766, consecutive day-off C 765 covers today, an AWOL case holds B's movement); the editor then returns the movement to pending review and
-- acknowledges it again (gm_commit_transition: a new, higher applied_seq, the guard on swap_day_off); cancelling C must leave the guard on that live swap. A rule that ignored a re-applied movement only because
-- a kept cancel left its link sent the guard on duty.
select pg_temp.mk(382, 'on_duty', pg_temp.d(100)); select pg_temp.mkco(765, 382, -1, 0); select pg_temp.mkdo(766, 382, 'swap_day_off', 0);
select pg_temp.mk(383, 'on_duty', pg_temp.d(100));
insert into t_x values ('kept766', pg_temp.mvof(766)::text);
insert into public.awol_cases (employee_id, closing_movement_id) values (pg_temp.g(383), pg_temp.mvof(766));
select pg_temp.as_user('a8a8a8a8-0000-4000-8000-0000000000a1'); set local role authenticated;
insert into t_x values ('r7_28a', pg_temp.rv(766, 382, 'cancelled')::text);
reset role;
insert into t_x values ('g28a', (select status from public.employees where id = pg_temp.g(382)));
update public.guard_movement_reports set review_status = 'pending', applied_to_status = false, reviewer_id = null, reviewed_at = null, prior_status = null, prior_detachment_id = null
 where id = (select v::uuid from t_x where k = 'kept766');
update public.employees set status = 'on_duty' where id = pg_temp.g(382);
insert into t_x values ('r7_28b', pg_temp.ack((select v::uuid from t_x where k = 'kept766'), 382, 'pending'));
insert into t_x values ('g28', (select status from public.employees where id = pg_temp.g(382)));
select pg_temp.as_user('a8a8a8a8-0000-4000-8000-0000000000a1'); set local role authenticated;
insert into t_x values ('r7_28', pg_temp.rv(765, 382, 'cancelled')::text);
reset role;
select is((select (v::jsonb)->>'status' || ':' || ((v::jsonb) ? 'movement_kept')::text from t_x where k = 'r7_28a') || ':' || (select v from t_x where k = 'g28a') || ':' || (select v from t_x where k = 'r7_28b') || ':' || (select v from t_x where k = 'g28'),
  'restored:true:consecutive_day_off:committed:swap_day_off', '#3115 T28 fixture: B cancelled with its movement kept and still linked, then the movement was acknowledged again and the guard is on swap_day_off');
select is((select (v::jsonb)->>'status' from t_x where k = 'r7_28') || ':' || (select status from public.employees where id = pg_temp.g(382)) || ':' || (select status from public.guard_requests where id = pg_temp.q(765)),
  'restored:swap_day_off:cancelled', '#3115 Fable P1: a kept cancel left the link, but the movement was applied again afterwards: it is a live swap and cancelling the consecutive day-off leaves the guard on it');

-- ---- from here on the assertions name guard_request_materialized_movements -------------------------------------------------------------------------------
-- T21 (record, allow). Failure caught: (a) no record for a movement an undo kept (R4-B1 returns), or a record naming the wrong request; (b) a record outliving its deleted movement; (c) a materialization that writes no
-- record, or one for the wrong pair or with another application's applied_seq (the suite deliberately makes one posting row with a missing movement; it has no movement to record).
select is((select rec.request_id::text from public.guard_request_materialized_movements rec where rec.movement_id = (select ((v::jsonb)->>'movement_kept')::uuid from t_x where k = 'ns_13a')), pg_temp.q(743)::text,
  '#3115 T21 (a): the movement T13''s undo kept has a record naming request 743');
select ok((select (v::jsonb)->>'movement_deleted' is not null from t_x where k = 'ns_15a')
          and not exists (select 1 from public.guard_request_materialized_movements rec where rec.movement_id = (select ((v::jsonb)->>'movement_deleted')::uuid from t_x where k = 'ns_15a')),
  '#3115 T21 (b): the movement T15''s cancel deleted left no record behind (the record dies with its movement)');
select is((select count(*) filter (where not exists (select 1 from public.guard_request_materialized_movements rec
                                                      where rec.movement_id = p.movement_id and rec.request_id = p.request_id and rec.applied_seq is not distinct from m.applied_seq))::text || ':' || (count(*) > 0)::text
            from public.guard_request_postings p join public.guard_movement_reports m on m.id = p.movement_id),
  '0:true', '#3115 T21 (c): every posting row whose movement exists has a record with the same movement and request and the movement''s applied_seq (the re-approval rematerialization included)');

-- T22 record check. Failure caught: a link an editor set and cleared forging a record for a real standalone swap (v1), which would hide it and send the guard on duty.
select is((select count(*)::int from public.guard_request_materialized_movements rec where rec.movement_id = (select v::uuid from t_x where k = 'sa22')), 0,
  '#3115 T22: a link set and cleared (by the owner path) records nothing for the standalone swap');
-- T23 record check. Failure caught: deleting the cancelled request erasing the fact that its kept movement was made for it.
select is((select rec.request_id::text || ':' || exists (select 1 from public.guard_requests r where r.id = rec.request_id)::text from public.guard_request_materialized_movements rec where rec.movement_id = (select v::uuid from t_x where k = 'kept762')),
  pg_temp.q(762)::text || ':false', '#3115 T23: the record of B2''s kept movement still names B2 although B2 is deleted');

-- T25 (Codex P2 lifetime). (a) UUID reuse, allow. Failure caught: an old record hiding a NEW standalone swap re-inserted under the same id (record must die with the movement). Sibling 767, then request 768 (kept, applied last).
select pg_temp.mk(384, 'on_duty', pg_temp.d(100)); select pg_temp.mkdo(767, 384, 'swap_day_off', 0); select pg_temp.mkdo(768, 384, 'swap_day_off', 0);
select pg_temp.mk(385, 'on_duty', pg_temp.d(100));
insert into t_x values ('mk25a', pg_temp.mvof(768)::text);
insert into public.awol_cases (employee_id, closing_movement_id) values (pg_temp.g(385), pg_temp.mvof(768));
select pg_temp.as_user('a8a8a8a8-0000-4000-8000-0000000000a1'); set local role authenticated;
insert into t_x values ('r7_25a', pg_temp.rv(768, 384, 'pending')::text);
reset role;
insert into t_x values ('rec25a', (select count(*)::text from public.guard_request_materialized_movements rec where rec.movement_id = (select v::uuid from t_x where k = 'mk25a')));
update public.awol_cases set closing_movement_id = null where employee_id = pg_temp.g(385);
delete from public.guard_movement_reports where id = (select v::uuid from t_x where k = 'mk25a');
select pg_temp.mksa(384, (select v::uuid from t_x where k = 'mk25a'));
select pg_temp.as_user('a8a8a8a8-0000-4000-8000-0000000000a1'); set local role authenticated;
insert into t_x values ('r7_25', pg_temp.rv(767, 384, 'cancelled')::text);
reset role;
select is((select v from t_x where k = 'rec25a') || ':' || (select count(*)::text from public.guard_request_materialized_movements rec where rec.movement_id = (select v::uuid from t_x where k = 'mk25a')), '1:0',
  '#3115 T25 (a): the kept movement had a record; once it was deleted and its id reused by a standalone swap, no record exists for that id');
select is((select (v::jsonb)->>'status' from t_x where k = 'r7_25') || ':' || (select status from public.employees where id = pg_temp.g(384)) || ':' || (select status from public.guard_requests where id = pg_temp.q(767)),
  'restored:swap_day_off:cancelled', '#3115 T25 (a): the standalone swap that reuses the id owns the status: cancelling the sibling leaves the guard on swap_day_off');
-- (b) rekey, deny. Failure caught: a kept movement re-keyed after its holder was cleared reading as standalone (the record must follow the new id). Sibling 769, then request 770 (kept, applied last).
select pg_temp.mk(386, 'on_duty', pg_temp.d(100)); select pg_temp.mkdo(769, 386, 'swap_day_off', 0); select pg_temp.mkdo(770, 386, 'swap_day_off', 0);
select pg_temp.mk(387, 'on_duty', pg_temp.d(100));
insert into t_x values ('mk25b', pg_temp.mvof(770)::text);
insert into public.awol_cases (employee_id, closing_movement_id) values (pg_temp.g(387), pg_temp.mvof(770));
select pg_temp.as_user('a8a8a8a8-0000-4000-8000-0000000000a1'); set local role authenticated;
insert into t_x values ('r7_25b', pg_temp.rv(770, 386, 'pending')::text);
reset role;
update public.awol_cases set closing_movement_id = null where employee_id = pg_temp.g(387);
insert into t_x values ('rk25b', pg_temp.try_dml(format('update public.guard_movement_reports set id = %L where id = %L', 'f8f8f8f8-0000-4000-8000-0000000009b2', (select v from t_x where k = 'mk25b'))));
select pg_temp.as_user('a8a8a8a8-0000-4000-8000-0000000000a1'); set local role authenticated;
insert into t_x values ('r7_25c', pg_temp.rv(769, 386, 'cancelled')::text);
reset role;
select is((select v from t_x where k = 'rk25b'), 'ok:1', '#3115 T25 (b) fixture: the kept movement was re-keyed (an existing trigger refusing the rekey would be reported, not worked around)');
select is((select rec.request_id::text from public.guard_request_materialized_movements rec where rec.movement_id = 'f8f8f8f8-0000-4000-8000-0000000009b2'), pg_temp.q(770)::text,
  '#3115 T25 (b): the record followed the movement to its new id and still names request 770');
select is((select (v::jsonb)->>'status' from t_x where k = 'r7_25c') || ':' || (select status from public.employees where id = pg_temp.g(386)) || ':' || (select status from public.guard_requests where id = pg_temp.q(769)),
  'restored:on_duty:cancelled', '#3115 T25 (b): a re-keyed kept movement is still no standalone swap: cancelling the sibling puts the guard on duty');

-- T26 (privileges and scope, allow + deny). Failure caught: an editor deleting a record (the kept movement reads as standalone: guard left on swap_day_off), anyone inserting one (a real standalone swap hidden:
-- guard sent on duty), a movement reader learning which request made it (request_id and recorded_at are not granted to authenticated). a6 supervises D1 (reads the movement), a7 supervises D3 only (does not).
insert into auth.users (id, email, aud, role) values
  ('a8a8a8a8-0000-4000-8000-0000000000a6', 'pgtap-lgr-reader@pgtap.invalid',  'authenticated', 'authenticated'),
  ('a8a8a8a8-0000-4000-8000-0000000000a7', 'pgtap-lgr-outsider@pgtap.invalid', 'authenticated', 'authenticated');
update public.profiles set roles = array['supervisor'], status = 'active' where id in ('a8a8a8a8-0000-4000-8000-0000000000a6', 'a8a8a8a8-0000-4000-8000-0000000000a7');
insert into public.employees (id, employee_type, status, full_name, user_id, linked_user_ids) values
  ('e8e8e8e8-0000-4000-8000-0000000009a6', 'supervisor', 'on_duty', 'Pgtap LGR Reader',   'a8a8a8a8-0000-4000-8000-0000000000a6', '{}'),
  ('e8e8e8e8-0000-4000-8000-0000000009a7', 'supervisor', 'on_duty', 'Pgtap LGR Outsider', 'a8a8a8a8-0000-4000-8000-0000000000a7', '{}');
insert into public.detachment_supervisors (detachment_id, employee_id) values
  ('d8d8d8d8-0000-4000-8000-000000000001', 'e8e8e8e8-0000-4000-8000-0000000009a6'), ('d8d8d8d8-0000-4000-8000-000000000003', 'e8e8e8e8-0000-4000-8000-0000000009a7');
insert into t_x select 'mv13', (v::jsonb)->>'movement_kept' from t_x where k = 'ns_13a';
insert into t_x select 'sa17', id::text from public.guard_movement_reports where guard_id = pg_temp.g(371) and movement_type = 'swap_day_off';
select pg_temp.as_user('a8a8a8a8-0000-4000-8000-0000000000a1'); set local role authenticated;
select is((select count(*)::int from public.guard_request_materialized_movements rec where rec.movement_id = (select v::uuid from t_x where k = 'mv13')), 1, '#3115 T26 allow: the Deployment editor reads the record of a movement it can read');
select is((select count(*)::int from public.guard_request_materialized_movements rec where rec.movement_id = (select v::uuid from t_x where k = 'mv13') and rec.applied_seq is not null), 1, '#3115 T26 allow: movement_id and applied_seq are readable columns');
select throws_ok($$select request_id from public.guard_request_materialized_movements$$, '42501', null, '#3115 T26 deny: the editor cannot read request_id');
select throws_ok($$select * from public.guard_request_materialized_movements$$, '42501', null, '#3115 T26 deny: the editor cannot SELECT * (it includes request_id and recorded_at)');
select throws_ok(format('insert into public.guard_request_materialized_movements (movement_id, request_id) values (%L, %L)', (select v from t_x where k = 'sa17'), pg_temp.q(752)), '42501', null, '#3115 T26 deny: authenticated cannot INSERT a record');
select throws_ok(format('update public.guard_request_materialized_movements set applied_seq = null where movement_id = %L', (select v from t_x where k = 'mv13')), '42501', null, '#3115 T26 deny: authenticated cannot UPDATE a record');
select throws_ok(format('delete from public.guard_request_materialized_movements where movement_id = %L', (select v from t_x where k = 'mv13')), '42501', null, '#3115 T26 deny: authenticated cannot DELETE a record');
reset role;
select pg_temp.as_user('a8a8a8a8-0000-4000-8000-0000000000a6'); set local role authenticated;
select is((select count(*)::int from public.guard_request_materialized_movements rec where rec.movement_id = (select v::uuid from t_x where k = 'mv13')), 1, '#3115 T26 allow: a supervisor of the movement''s store reads movement_id and applied_seq');
select throws_ok($$select request_id from public.guard_request_materialized_movements$$, '42501', null, '#3115 T26 deny: a reader of the movement still cannot learn which request made it');
reset role;
select pg_temp.as_user('a8a8a8a8-0000-4000-8000-0000000000a7'); set local role authenticated;
select is((select count(*)::int from public.guard_request_materialized_movements rec where rec.movement_id = (select v::uuid from t_x where k = 'mv13')), 0, '#3115 T26 deny: a supervisor of another store sees no record of a movement they cannot read');
reset role;
set local role anon;
select throws_ok($$select movement_id from public.guard_request_materialized_movements$$, '42501', null, '#3115 T26 deny: anon cannot SELECT the record table');
reset role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true); set local role service_role;
select throws_ok(format('insert into public.guard_request_materialized_movements (movement_id, request_id) values (%L, %L)', (select v from t_x where k = 'sa17'), pg_temp.q(752)), '42501', null, '#3115 T26 deny: service_role cannot INSERT a record');
select throws_ok(format('delete from public.guard_request_materialized_movements where movement_id = %L', (select v from t_x where k = 'mv13')), '42501', null, '#3115 T26 deny: service_role cannot DELETE a record');
reset role;
select pg_temp.setcl('');
select ok(not exists (select 1 from unnest(array['anon', 'authenticated', 'service_role']) r where has_function_privilege(r, 'public.guard_request_postings_record_movement()', 'EXECUTE'))
          and not exists (select 1 from pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a where p.oid = 'public.guard_request_postings_record_movement()'::regprocedure and a.grantee = 0),
  '#3115 T26 deny: the record trigger function is executable by PUBLIC, anon, authenticated and service_role: nobody');

-- T27 (recheck P1, allow). Failure caught: the creation record hiding an independent LATER application. A consecutive day-off C (771) covers today, a swap S (772) is materialized on top, S is undone to pending with an FK
-- holder (guard back on consecutive_day_off, movement kept, record); the editor returns the kept movement to pending review and acknowledges it again (gm_commit_transition: a new applied_seq, guard on swap_day_off);
-- cancelling C must leave the guard on that live swap, not send it on duty.
select pg_temp.mk(388, 'on_duty', pg_temp.d(100)); select pg_temp.mkco(771, 388, -1, 0); select pg_temp.mkdo(772, 388, 'swap_day_off', 0);
select pg_temp.mk(389, 'on_duty', pg_temp.d(100));
insert into t_x values ('kept772', pg_temp.mvof(772)::text);
insert into public.awol_cases (employee_id, closing_movement_id) values (pg_temp.g(389), pg_temp.mvof(772));
select pg_temp.as_user('a8a8a8a8-0000-4000-8000-0000000000a1'); set local role authenticated;
insert into t_x values ('r7_27a', pg_temp.rv(772, 388, 'pending')::text);
reset role;
insert into t_x values ('g27a', (select status from public.employees where id = pg_temp.g(388)));
insert into t_x values ('rec27', (select (rec.applied_seq = m.applied_seq)::text from public.guard_request_materialized_movements rec join public.guard_movement_reports m on m.id = rec.movement_id where rec.movement_id = (select v::uuid from t_x where k = 'kept772')));
update public.guard_movement_reports set review_status = 'pending', applied_to_status = false, reviewer_id = null, reviewed_at = null, prior_status = null, prior_detachment_id = null
 where id = (select v::uuid from t_x where k = 'kept772');
update public.employees set status = 'on_duty' where id = pg_temp.g(388);
insert into t_x values ('r7_27b', pg_temp.ack((select v::uuid from t_x where k = 'kept772'), 388, 'pending'));
insert into t_x values ('g27', (select status from public.employees where id = pg_temp.g(388)));
select pg_temp.as_user('a8a8a8a8-0000-4000-8000-0000000000a1'); set local role authenticated;
insert into t_x values ('r7_27', pg_temp.rv(771, 388, 'cancelled')::text);
reset role;
select is((select (v::jsonb)->>'status' from t_x where k = 'r7_27a') || ':' || (select v from t_x where k = 'g27a') || ':' || (select v from t_x where k = 'rec27'), 'restored:consecutive_day_off:true', '#3115 T27 fixture: the undo kept the movement (record carries its application) and the guard is back on the consecutive day-off');
select is((select (rec.applied_seq is distinct from m.applied_seq)::text from public.guard_request_materialized_movements rec join public.guard_movement_reports m on m.id = rec.movement_id where rec.movement_id = (select v::uuid from t_x where k = 'kept772')) || ':' || (select v from t_x where k = 'r7_27b') || ':' || (select v from t_x where k = 'g27'),
  'true:committed:swap_day_off', '#3115 T27 fixture: the editor acknowledged the kept movement again: it carries a new applied_seq the record does not');
select is((select (v::jsonb)->>'status' from t_x where k = 'r7_27') || ':' || (select status from public.employees where id = pg_temp.g(388)) || ':' || (select status from public.guard_requests where id = pg_temp.q(771)),
  'restored:swap_day_off:cancelled', '#3115 recheck P1: a kept movement applied again on its own is an independent swap: cancelling the consecutive day-off leaves the guard on it');

-- ======================================================================================================================
-- 14. #3123 (migration 20270124120100_dayoff_release_evidence.sql, enforce, licence expired): the released lender's evidence, read at use time
-- ======================================================================================================================
-- Failure caught (E1-E3): cancelling / un-approving the OLDER day-off while a newer one (borrowed from it, or a chain on top of it) still runs deleted the older request's posting and movement, so the
-- newer request's later return found no lender / no predecessor: held (EWL01, hold + notice) in enforce with an expired licence although the guard's own ledger history proves the return.
-- Guards 950-969, requests 3000-3099; every fixture is one transaction, so a chain (K2) answers 'defer' until applied_txid is moved back (technique of K2 direct above).
select pg_temp.setcl('');
update public.licence_posting_settings set mode = 'report' where id;
-- evidence rows of one survivor (shape optional); -1 while the table does not exist, so a red run reports failures instead of aborting the whole file
create function pg_temp.evn(p_survivor int, p_shape text default null) returns int language plpgsql as $f$
begin
  if to_regclass('public.licence_dayoff_released_lenders') is null then return -1; end if;
  return (select count(*)::int from public.licence_dayoff_released_lenders x where x.survivor_request_id = pg_temp.q(p_survivor) and (p_shape is null or x.shape = p_shape));
end $f$;
-- the dispatcher as the nightly return / the undo issuer call it, for survivor p_rq of guard p_gd back to the guard's store
create function pg_temp.dg(p_rq int, p_gd int, p_mode text default 'nightly') returns text language sql as $f$
  select public.licence_dayoff_return_grant(pg_temp.q(p_rq), pg_temp.g(p_gd), 'd8d8d8d8-0000-4000-8000-000000000001', p_mode, 'x', null) $f$;
create function pg_temp.cp(p_rq int, p_gd int, p_undo boolean default false) returns text language sql as $f$
  select public.licence_dayoff_chain_proof(pg_temp.q(p_rq), pg_temp.g(p_gd), 'd8d8d8d8-0000-4000-8000-000000000001', p_undo) $f$;
-- the real revert RPC as the editor, in enforce, back to report afterwards. The released-lender evidence keeps its rows only for a delete the wrapper runs as the OUTERMOST PL/pgSQL frame (R5-B1), which is how
-- PostgREST reaches it (a top-level select), so the wrapper is called by a top-level statement here (a view over a one-row driver table), never from inside another PL/pgSQL function (a helper like pg_temp.rv above).
-- Per call: select pg_temp.rvq_on(rq, gd, to); insert into t_x select 'key', v from rvq; select pg_temp.rvq_off();
create temp table rvq_in (rq int, gd int, to_ text);
create view pg_temp.rvq as
  select public.gm_revert_request_bound(pg_temp.q(i.rq), 'approved',
    case i.to_ when 'pending' then jsonb_build_object('status', 'pending', 'approved_at', null, 'approved_by', null)
               else jsonb_build_object('status', 'cancelled', 'cancelled_at', now()) end,
    jsonb_build_object('reason', 'pgtap'), false, null,
    p_expected_movement_id => (select r.materialized_movement_id from public.guard_requests r where r.id = pg_temp.q(i.rq)), p_expected_restore_det => (select case when r2.request_type = 'transfer' then r2.detachment_id end from public.guard_requests r2 where r2.id = pg_temp.q(i.rq)))::text as v
  from rvq_in i;
grant select on pg_temp.rvq to authenticated;
create function pg_temp.rvq_on(p_rq int, p_gd int, p_to text) returns void language plpgsql as $f$
begin
  delete from rvq_in;
  insert into rvq_in values (p_rq, p_gd, p_to);
  update public.licence_posting_settings set mode = 'enforce' where id;
  perform pg_temp.as_user('a8a8a8a8-0000-4000-8000-0000000000a1');
  set local role authenticated;
end $f$;
create function pg_temp.rvq_off() returns void language plpgsql as $f$
begin
  reset role;
  update public.licence_posting_settings set mode = 'report' where id;
end $f$;

-- E1 (T2 shape, borrow). Swap A (3000, yesterday) and swap N (3001, today, borrowed onto A's ledger row); A is cancelled through the real RPC: the guard stays on N's swap day-off (restored:swap_day_off).
select pg_temp.mk(950, 'on_duty', pg_temp.d(100)); select pg_temp.mkdo(3000, 950, 'swap_day_off', -1); select pg_temp.mkdo(3001, 950, 'swap_day_off', 0); select pg_temp.expire(950);
insert into t_x values ('e1_op', pg_temp.liveop(950)::text);
select pg_temp.rvq_on(3000, 950, 'cancelled'); insert into t_x select 'e1_rv', v from rvq; select pg_temp.rvq_off();
select is((select (v::jsonb)->>'status' from t_x where k = 'e1_rv') || ':' || (select status from public.employees where id = pg_temp.g(950)) || ':' || (select status from public.guard_requests where id = pg_temp.q(3000)),
  'restored:swap_day_off:cancelled', '#3123 E1 fixture: cancelling the older swap leaves the guard on the newer swap''s day-off (A''s posting and movement are gone)');
select is(pg_temp.dg(3001, 950), 'ok', '#3123 E1: N''s nightly return is proven through the released lender A''s live ledger row (today unproven: held)');
select is(pg_temp.evn(3001, 'borrow') || ':' || (pg_temp.liveop(950)::text = (select v from t_x where k = 'e1_op'))::text, '1:true', '#3123 E1: one evidence row names N, and the live ledger row is still A''s original (release wrote no ledger row)');

-- E2 (T5 shape, chain, BOTH halves). Consecutive C (3002, yesterday-today) then swap B (3003, today) onto C's row; C is cancelled. Written in this transaction: the chain answers 'defer' (the trigger's rule 3 would
-- turn B's row into a false row), through the proof and through the dispatcher; once B's row belongs to an earlier transaction both answer 'ok'.
select pg_temp.mk(951, 'on_duty', pg_temp.d(100)); select pg_temp.mkco(3002, 951, -1, 0); select pg_temp.mkdo(3003, 951, 'swap_day_off', 0); select pg_temp.expire(951);
select pg_temp.rvq_on(3002, 951, 'cancelled'); insert into t_x select 'e2_rv', v from rvq; select pg_temp.rvq_off();
select is((select (v::jsonb)->>'status' from t_x where k = 'e2_rv') || ':' || (select status from public.employees where id = pg_temp.g(951)) || ':' || (select status from public.guard_requests where id = pg_temp.q(3002)),
  'restored:swap_day_off:cancelled', '#3123 E2 fixture: cancelling the older consecutive day-off leaves the guard on B''s swap');
select is(pg_temp.cp(3003, 951) || ':' || pg_temp.dg(3003, 951), 'defer:defer', '#3123 E2 (written in this transaction): the chain proof and the dispatcher both answer defer (today NULL / unproven: held)');
update public.licence_applied_ops set applied_txid = applied_txid - 1 where employee_id = pg_temp.g(951);
select is(pg_temp.cp(3003, 951) || ':' || pg_temp.cp(3003, 951, true) || ':' || pg_temp.dg(3003, 951), 'ok:ok:ok', '#3123 E2 (the row belongs to an earlier transaction): the chain proof is ok nightly and undo, and the dispatcher grants');
select is(pg_temp.evn(3003, 'chain'), 1, '#3123 E2: one chain evidence row names B');

-- E2b (Fable F1). Consecutive C (3004, 3 days ago .. 2 days ago), swap B (3005, yesterday) onto C's row, swap B2 (3006, today) onto B's row (pinned to the same ledger row); C is cancelled: B2, the posting that
-- will return, gets a row too (the evidence is one row per posting pinned to the row, not only the row's own request).
select pg_temp.mk(952, 'on_duty', pg_temp.d(100)); select pg_temp.mkco(3004, 952, -3, -2); select pg_temp.mkdo(3005, 952, 'swap_day_off', -1); select pg_temp.mkdo(3006, 952, 'swap_day_off', 0); select pg_temp.expire(952);
select pg_temp.rvq_on(3004, 952, 'cancelled'); insert into t_x select 'e2b_rv', v from rvq; select pg_temp.rvq_off();
select is(pg_temp.cp(3006, 952), 'defer', '#3123 E2b: the swap on top of the swap (B2) is provable in the transaction that wrote the chain (defer), not only B itself');
update public.licence_applied_ops set applied_txid = applied_txid - 1 where employee_id = pg_temp.g(952);
select is(pg_temp.cp(3006, 952) || ':' || pg_temp.dg(3006, 952) || ':' || pg_temp.evn(3006, 'chain') || ':' || pg_temp.evn(3005, 'chain'), 'ok:ok:1:1', '#3123 E2b: B2 is ok through the proof and the dispatcher, with one evidence row for B2 and one for B');

-- E3 (restricted admin's status-only undo of A, borrow). A restricted admin (cannot edit Deployment) moves A approved -> pending with a plain UPDATE: the movement and the ledger row stay, the posting row goes.
select pg_temp.mk(953, 'on_duty', pg_temp.d(100)); select pg_temp.mkdo(3007, 953, 'swap_day_off', -1); select pg_temp.mkdo(3008, 953, 'swap_day_off', 0); select pg_temp.expire(953);
-- #3315: a restricted admin's raw un-approve of a request whose movement is in force is refused now (section 37), so the status-only write this case captures is the owner's, carrying the restricted admin's claims.
select pg_temp.as_user('a8a8a8a8-0000-4000-8000-0000000000a2');
update public.guard_requests set status = 'pending', approved_at = null, approved_by = null where id = pg_temp.q(3007);
select is((select status from public.guard_requests where id = pg_temp.q(3007)) || ':' || (select count(*)::int from public.guard_request_postings where request_id = pg_temp.q(3007)), 'pending:0', '#3123 E3 fixture: the status-only undo went through (the owner write, restricted admin claims) and dropped A''s posting row');
select is(pg_temp.dg(3008, 953), 'ok', '#3123 E3: the undo edge a restricted admin has captures the lender, so N''s return is proven (today unproven: held)');

-- ---- deny tests (D1-D10). Each fixture asserts, immediately before the denying step, that evidence exists and (where the mutation comes AFTER the release) that the same call is 'ok': a fixture that was
-- never provable would pass every denial. 'unproven' = the dispatcher answers no proof (enforce: the caller's UPDATE is refused EWL01 with hold + notice); NULL = the chain proof answers nothing.
select pg_temp.setcl('');   -- E3 left a restricted admin's claims: the fixtures materialize as the service
-- release by an owner UPDATE (the capture trigger fires on any statement that moves an approved request out of approved; the request's movement stays)
create function pg_temp.rel(p_rq int) returns void language sql as $f$
  update public.guard_requests set status = 'cancelled', cancelled_at = now() where id = pg_temp.q(p_rq) $f$;
-- the nightly answer as text (a NULL chain answer reads 'NULL')
create function pg_temp.cpn(p_rq int, p_gd int) returns text language sql as $f$ select coalesce(pg_temp.cp(p_rq, p_gd), 'NULL') $f$;

-- D1 (a reader that drops the survivor's movement term). N's movement is withdrawn AFTER the release, as the owner with the invalidation triggers off (they would drop N's posting row and hide the term).
select pg_temp.mk(954, 'on_duty', pg_temp.d(100)); select pg_temp.mkdo(3010, 954, 'swap_day_off', -1); select pg_temp.mkdo(3011, 954, 'swap_day_off', 0); select pg_temp.expire(954);
select pg_temp.rvq_on(3010, 954, 'cancelled'); insert into t_x select 'd1_rv', v from rvq; select pg_temp.rvq_off();
insert into t_x values ('d1_ctl', pg_temp.evn(3011, 'borrow') || ':' || pg_temp.dg(3011, 954));
set local session_replication_role = replica;
update public.guard_movement_reports set review_status = 'withdrawn' where id = pg_temp.mvof(3011);
set local session_replication_role = origin;
select is((select v from t_x where k = 'd1_ctl') || '|' || pg_temp.dg(3011, 954), '1:ok|unproven', '#3123 D1: N''s movement withdrawn after the release (the posting row left in place): the evidence is not used (control before the change: 1 row, ok)');

-- D2 (a reader that drops OWN on the undo path). A newer applied same-type standalone movement owns the status: the undo is denied, the nightly return (no movements in OWN) is not.
select pg_temp.mk(955, 'on_duty', pg_temp.d(100)); select pg_temp.mkdo(3012, 955, 'swap_day_off', -1); select pg_temp.mkdo(3013, 955, 'swap_day_off', 0); select pg_temp.expire(955);
select pg_temp.rvq_on(3012, 955, 'cancelled'); insert into t_x select 'd2_rv', v from rvq; select pg_temp.rvq_off();
insert into t_x values ('d2_ctl', pg_temp.evn(3013, 'borrow') || ':' || pg_temp.dg(3013, 955, 'nightly') || ':' || pg_temp.dg(3013, 955, 'undo'));
select pg_temp.mvx(955, 1);
select is((select v from t_x where k = 'd2_ctl') || '|' || pg_temp.dg(3013, 955, 'nightly') || ':' || pg_temp.dg(3013, 955, 'undo'), '1:ok:ok|ok:unproven', '#3123 D2: a later applied same-type movement owns the status: the undo is denied (OWN), the nightly return is not (control before: ok, ok)');

-- D3 (a reader that drops the prior_status = on_duty term). The lender's live row is an entry from borrowed, not from duty.
select pg_temp.mk(956, 'on_duty', pg_temp.d(100)); select pg_temp.mkdo(3014, 956, 'swap_day_off', -1); select pg_temp.mkdo(3015, 956, 'swap_day_off', 0); select pg_temp.expire(956);
select pg_temp.rvq_on(3014, 956, 'cancelled'); insert into t_x select 'd3_rv', v from rvq; select pg_temp.rvq_off();
insert into t_x values ('d3_ctl', pg_temp.evn(3015, 'borrow') || ':' || pg_temp.dg(3015, 956));
update public.licence_applied_ops set prior_status = 'borrowed' where employee_id = pg_temp.g(956) and superseded_at is null;
select is((select v from t_x where k = 'd3_ctl') || '|' || pg_temp.dg(3015, 956), '1:ok|unproven', '#3123 D3: the lender''s live row was entered from borrowed, not on_duty: not the inverse of the return (control before: ok)');

-- D4 (capture is as strict as K1). N's posting row is gone BEFORE the release: no evidence. The sibling fixture (D4b), identical but for that, DOES capture.
select pg_temp.mk(957, 'on_duty', pg_temp.d(100)); select pg_temp.mkdo(3016, 957, 'swap_day_off', -1); select pg_temp.mkdo(3017, 957, 'swap_day_off', 0); select pg_temp.expire(957);
delete from public.guard_request_postings where request_id = pg_temp.q(3017);
select pg_temp.rvq_on(3016, 957, 'cancelled'); insert into t_x select 'd4_rv', v from rvq; select pg_temp.rvq_off();
select pg_temp.mk(958, 'on_duty', pg_temp.d(100)); select pg_temp.mkdo(3018, 958, 'swap_day_off', -1); select pg_temp.mkdo(3019, 958, 'swap_day_off', 0); select pg_temp.expire(958);
select pg_temp.rvq_on(3018, 958, 'cancelled'); insert into t_x select 'd4b_rv', v from rvq; select pg_temp.rvq_off();
select is(pg_temp.evn(3019, 'borrow') || ':' || pg_temp.dg(3019, 958), '1:ok', '#3123 D4 sibling: the same fixture with N''s posting row intact DOES capture and is proven');
select is(pg_temp.evn(3017) || ':' || pg_temp.dg(3017, 957), '0:unproven', '#3123 D4: N''s posting row deleted before the release: nothing is captured and nothing is proven');

-- D5 (the evidence dies with the ledger row it names). (a) a noted employee change after the release supersedes l; (b) l superseded by the owner with the guard still on the day-off (the live-row term alone).
select pg_temp.mk(959, 'on_duty', pg_temp.d(100)); select pg_temp.mkdo(3020, 959, 'swap_day_off', -1); select pg_temp.mkdo(3021, 959, 'swap_day_off', 0); select pg_temp.expire(959);
select pg_temp.rvq_on(3020, 959, 'cancelled'); insert into t_x select 'd5_rv', v from rvq; select pg_temp.rvq_off();
insert into t_x values ('d5_ctl', pg_temp.evn(3021, 'borrow') || ':' || pg_temp.dg(3021, 959));
insert into t_x values ('d5_mv', pg_temp.mvx(959, -1, 'consecutive_day_off')::text);
select public.licence_note_applied_op_core((select v::uuid from t_x where k = 'd5_mv'), null, pg_temp.g(959));
update public.employees set status = 'consecutive_day_off' where id = pg_temp.g(959);
select is((select v from t_x where k = 'd5_ctl') || '|' || pg_temp.dg(3021, 959) || ':' || (select count(*)::int from public.licence_applied_ops where employee_id = pg_temp.g(959) and superseded_at is null and request_id is null),
  '1:ok|unproven:1', '#3123 D5a: a noted employee change after the release supersedes the lender''s row and kills the evidence (control before: ok)');
select pg_temp.mk(960, 'on_duty', pg_temp.d(100)); select pg_temp.mkdo(3022, 960, 'swap_day_off', -1); select pg_temp.mkdo(3023, 960, 'swap_day_off', 0); select pg_temp.expire(960);
select pg_temp.rvq_on(3022, 960, 'cancelled'); insert into t_x select 'd5b_rv', v from rvq; select pg_temp.rvq_off();
insert into t_x values ('d5b_ctl', pg_temp.evn(3023, 'borrow') || ':' || pg_temp.dg(3023, 960));
update public.licence_applied_ops set superseded_at = now() where employee_id = pg_temp.g(960) and superseded_at is null;
select is((select v from t_x where k = 'd5b_ctl') || '|' || pg_temp.dg(3023, 960), '1:ok|unproven', '#3123 D5b: the lender''s row no longer live while the guard still sits on the day-off: not proven (control before: ok)');

-- D6 (every store must equal the requested one). Borrow: the return to ANOTHER store; chain: the proof asked for ANOTHER store answers NULL.
select pg_temp.mk(961, 'on_duty', pg_temp.d(100)); select pg_temp.mkdo(3024, 961, 'swap_day_off', -1); select pg_temp.mkdo(3025, 961, 'swap_day_off', 0); select pg_temp.expire(961);
select pg_temp.rvq_on(3024, 961, 'cancelled'); insert into t_x select 'd6_rv', v from rvq; select pg_temp.rvq_off();
select is(pg_temp.evn(3025, 'borrow') || ':' || pg_temp.dg(3025, 961) || '|' || public.licence_dayoff_return_grant(pg_temp.q(3025), pg_temp.g(961), 'd8d8d8d8-0000-4000-8000-000000000002', 'nightly', 'x', null),
  '1:ok|unproven', '#3123 D6 (borrow): the return to another store than the lender''s is not proven (control: the guard''s own store is ok)');
select pg_temp.mk(962, 'on_duty', pg_temp.d(100)); select pg_temp.mkco(3026, 962, -1, 0); select pg_temp.mkdo(3027, 962, 'swap_day_off', 0); select pg_temp.expire(962);
select pg_temp.rvq_on(3026, 962, 'cancelled'); insert into t_x select 'd6c_rv', v from rvq; select pg_temp.rvq_off();
update public.licence_applied_ops set applied_txid = applied_txid - 1 where employee_id = pg_temp.g(962);
select is(pg_temp.evn(3027, 'chain') || ':' || pg_temp.cp(3027, 962) || '|' || coalesce(public.licence_dayoff_chain_proof(pg_temp.q(3027), pg_temp.g(962), 'd8d8d8d8-0000-4000-8000-000000000002', false), 'NULL'),
  '1:ok|NULL', '#3123 D6 (chain): the same chain asked for another store answers NULL (control: the guard''s own store is ok)');

-- D7 (Codex A1: the evidence is bound to the returning posting). C (consecutive, yesterday-today) then B (swap, today) onto C's row; C is released: B is provable. A swap D (today, a higher request id) posted onto B's row AFTER the release has no evidence.
select pg_temp.mk(963, 'on_duty', pg_temp.d(100)); select pg_temp.mkco(3028, 963, -1, 0); select pg_temp.mkdo(3029, 963, 'swap_day_off', 0); select pg_temp.expire(963);
select pg_temp.rvq_on(3028, 963, 'cancelled'); insert into t_x select 'd7_rv', v from rvq; select pg_temp.rvq_off();
update public.licence_applied_ops set applied_txid = applied_txid - 1 where employee_id = pg_temp.g(963);
insert into t_x values ('d7_ctl', pg_temp.evn(3029, 'chain') || ':' || pg_temp.cpn(3029, 963));
select pg_temp.mkdo(3030, 963, 'swap_day_off', 0);
select is((select v from t_x where k = 'd7_ctl') || '|' || pg_temp.evn(3030) || ':' || pg_temp.cpn(3030, 963) || ':' || pg_temp.dg(3030, 963), '1:ok|0:NULL:unproven',
  '#3123 D7: a swap D posted onto B''s row after C''s release has no evidence: the chain proof answers NULL and the dispatcher unproven (control before: B ok)');

-- D8 (Codex A2: the lender's full identity). (a) at capture: A's posting names a movement other than the one the live ledger row names (re-materialized onto the unchanged status): no evidence, sibling (D8b) captures;
-- (b) at use: the live row's movement is changed after the capture.
select pg_temp.mk(964, 'on_duty', pg_temp.d(100)); select pg_temp.mkdo(3031, 964, 'swap_day_off', -1); select pg_temp.mkdo(3032, 964, 'swap_day_off', 0); select pg_temp.expire(964);
insert into t_x values ('d8_mv', pg_temp.mvx(964, -1)::text);
set local session_replication_role = replica;
update public.guard_request_postings set movement_id = (select v::uuid from t_x where k = 'd8_mv') where request_id = pg_temp.q(3031);
update public.guard_requests set materialized_movement_id = (select v::uuid from t_x where k = 'd8_mv') where id = pg_temp.q(3031);
set local session_replication_role = origin;
select pg_temp.rel(3031);
select pg_temp.mk(965, 'on_duty', pg_temp.d(100)); select pg_temp.mkdo(3033, 965, 'swap_day_off', -1); select pg_temp.mkdo(3034, 965, 'swap_day_off', 0); select pg_temp.expire(965);
select pg_temp.rel(3033);
select is(pg_temp.evn(3034, 'borrow') || ':' || pg_temp.dg(3034, 965), '1:ok', '#3123 D8 sibling: the unchanged fixture DOES capture and is proven');
select is(pg_temp.evn(3032) || ':' || pg_temp.dg(3032, 964), '0:unproven', '#3123 D8a: the lender''s posting names another movement than the live ledger row: nothing is captured, nothing is proven');
select pg_temp.mk(966, 'on_duty', pg_temp.d(100)); select pg_temp.mkdo(3035, 966, 'swap_day_off', -1); select pg_temp.mkdo(3036, 966, 'swap_day_off', 0); select pg_temp.expire(966);
select pg_temp.rel(3035);
insert into t_x values ('d8b_ctl', pg_temp.evn(3036, 'borrow') || ':' || pg_temp.dg(3036, 966));
update public.licence_applied_ops set movement_id = pg_temp.mvx(966, -1) where employee_id = pg_temp.g(966) and superseded_at is null;
select is((select v from t_x where k = 'd8b_ctl') || '|' || pg_temp.dg(3036, 966), '1:ok|unproven', '#3123 D8b: the live ledger row''s movement is no longer the one captured: the evidence is not used (control before: ok)');

-- D9 (Codex A3: the calendar order is read from the evidence). The backdated chain (a consecutive C materialized first, a swap B dated BEFORE it posted after) is denied after the release as before it, and so is a
-- same-date pair whose request ids are the wrong way round; the siblings in the right order are proven. Released by an owner UPDATE (the guard stays on B's swap).
select pg_temp.mk(967, 'on_duty', pg_temp.d(100)); select pg_temp.mkco(3040, 967, -3, -3); select pg_temp.mkdo(3041, 967, 'swap_day_off', -4); select pg_temp.expire(967);
select pg_temp.rel(3040);
select pg_temp.mk(968, 'on_duty', pg_temp.d(100)); select pg_temp.mkco(3042, 968, -4, -4); select pg_temp.mkdo(3043, 968, 'swap_day_off', -3); select pg_temp.expire(968);
select pg_temp.rel(3042);
select pg_temp.mk(969, 'on_duty', pg_temp.d(100)); select pg_temp.mkco(3045, 969, -3, -3); select pg_temp.mkdo(3044, 969, 'swap_day_off', -3); select pg_temp.expire(969);
select pg_temp.rel(3045);
select pg_temp.mk(970, 'on_duty', pg_temp.d(100)); select pg_temp.mkco(3046, 970, -3, -3); select pg_temp.mkdo(3047, 970, 'swap_day_off', -3); select pg_temp.expire(970);
select pg_temp.rel(3046);
update public.licence_applied_ops set applied_txid = applied_txid - 1 where employee_id in (pg_temp.g(967), pg_temp.g(968), pg_temp.g(969), pg_temp.g(970));
select is(pg_temp.evn(3043, 'chain') || ':' || pg_temp.cpn(3043, 968) || ':' || pg_temp.evn(3047, 'chain') || ':' || pg_temp.cpn(3047, 970), '1:ok:1:ok', '#3123 D9 siblings: a chain in calendar order (an earlier date, and the same date with the lower request id first) is proven after the release');
select is(pg_temp.evn(3041, 'chain') || ':' || pg_temp.cpn(3041, 967), '1:NULL', '#3123 D9a: the backdated chain (B dated before the released C) captured evidence but is denied at use (the calendar order is read from the evidence)');
select is(pg_temp.evn(3044, 'chain') || ':' || pg_temp.cpn(3044, 969), '1:NULL', '#3123 D9b: the same date with the wrong request id order is denied at use (the tie break)');

-- D10 (Fable F2, third evidence shape, #21). Releasing the MIDDLE request of a mixed chain (C consecutive, B swap, B2 swap onto B's row; B cancelled): B's row was entered from a day-off, not from duty, so the borrow
-- reader refuses it, and the chain proof used to need B's own posting, which is gone. The evidence row captured for B2 (shape borrow) now replaces the ledger owner's posting and movement in the chain proof, so B2's
-- return is proven (nightly and undo), through the proof and through the dispatcher.
select pg_temp.mk(971, 'on_duty', pg_temp.d(100)); select pg_temp.mkco(3050, 971, -3, -2); select pg_temp.mkdo(3051, 971, 'swap_day_off', -1); select pg_temp.mkdo(3052, 971, 'swap_day_off', 0); select pg_temp.expire(971);
select pg_temp.rvq_on(3051, 971, 'cancelled'); insert into t_x select 'd10_rv', v from rvq; select pg_temp.rvq_off();
select is(pg_temp.cp(3052, 971) || ':' || pg_temp.dg(3052, 971), 'defer:defer', '#21 D10 (written in this transaction): the middle-release branch of the chain proof and the dispatcher both answer defer (the ledger row belongs to this transaction: held)');
update public.licence_applied_ops set applied_txid = applied_txid - 1 where employee_id = pg_temp.g(971);
select is(pg_temp.evn(3052, 'borrow') || ':' || pg_temp.cpn(3052, 971) || ':' || pg_temp.cp(3052, 971, true) || ':' || pg_temp.dg(3052, 971), '1:ok:ok:ok', '#21 D10: releasing the middle request of a mixed chain leaves the last swap''s return proven (the released ledger owner''s evidence stands in for its posting and movement)');

-- D10a (#21, the third shape is bound). The same release, three ways to use its evidence elsewhere: (date) the middle request B dated BEFORE the older consecutive C is denied as D9a is (the calendar order is read from the
-- evidence); (guard) the proof of D10's B2 asked for another guard is denied; (another chain) a swap B3 that posts onto the same live row AFTER the release has no evidence row of its own and is denied. Each denial has its
-- own control in the same fixture: the one fact changed (the evidence's date; a copy of B2's evidence row for B3) turns the same call to 'ok', so the denial is that binding and nothing else.
select pg_temp.mk(9001, 'on_duty', pg_temp.d(100)); select pg_temp.mkco(3900, 9001, -3, -2); select pg_temp.mkdo(3901, 9001, 'swap_day_off', -4); select pg_temp.mkdo(3902, 9001, 'swap_day_off', 0); select pg_temp.expire(9001);
select pg_temp.rvq_on(3901, 9001, 'cancelled'); insert into t_x select 'd10a_rv1', v from rvq; select pg_temp.rvq_off();
select pg_temp.mk(9002, 'on_duty', pg_temp.d(100)); select pg_temp.mkco(3903, 9002, -3, -2); select pg_temp.mkdo(3904, 9002, 'swap_day_off', -1); select pg_temp.mkdo(3905, 9002, 'swap_day_off', 0); select pg_temp.expire(9002);
select pg_temp.rvq_on(3904, 9002, 'cancelled'); insert into t_x select 'd10a_rv2', v from rvq; select pg_temp.rvq_off();
select pg_temp.mkdo(3906, 9002, 'swap_day_off', 0);
update public.licence_applied_ops set applied_txid = applied_txid - 1 where employee_id in (pg_temp.g(9001), pg_temp.g(9002));
insert into t_x values ('d10a_date', pg_temp.evn(3902, 'borrow') || ':' || pg_temp.cpn(3902, 9001)), ('d10a_guard', pg_temp.cpn(3052, 9001) || ':' || (select count(*)::int from public.guard_request_postings where request_id = pg_temp.q(3906))), ('d10a_b3', pg_temp.cpn(3906, 9002));
update public.licence_dayoff_released_lenders set lender_start_date = pg_temp.d(-1) where survivor_request_id = pg_temp.q(3902);
insert into public.licence_dayoff_released_lenders (shape, employee_id, lender_request_id, lender_movement_id, ledger_op_id, lender_start_date, survivor_request_id, survivor_movement_id)
  select shape, employee_id, lender_request_id, lender_movement_id, ledger_op_id, lender_start_date, pg_temp.q(3906), pg_temp.mvof(3906) from public.licence_dayoff_released_lenders where survivor_request_id = pg_temp.q(3905);
insert into t_x select 'd10a_dt', lender_start_date::text from public.licence_dayoff_released_lenders where survivor_request_id = pg_temp.q(3906);
update public.licence_dayoff_released_lenders set lender_start_date = null where survivor_request_id = pg_temp.q(3906);
insert into t_x values ('d10a_nulldate', pg_temp.cpn(3906, 9002));
update public.licence_dayoff_released_lenders set lender_start_date = (select v from t_x where k = 'd10a_dt')::date where survivor_request_id = pg_temp.q(3906);
select is((select v from t_x where k = 'd10a_nulldate') || ':' || pg_temp.cpn(3906, 9002), 'NULL:ok', '#21 D10a (a borrow evidence row captured before this apply has no start date): the proof is refused, and the same row with its date restored is ok (the date is what the calendar check reads)');
select is((select v from t_x where k = 'd10a_date') || ':' || pg_temp.cpn(3902, 9001) || '|' || (select v from t_x where k = 'd10a_guard') || '|' || (select v from t_x where k = 'd10a_b3') || ':' || pg_temp.cpn(3906, 9002),
  '1:NULL:ok|NULL:1|NULL:ok', '#21 D10a: the middle-release evidence is not used for a middle request dated before the older day-off, for another guard, or for a swap posted after the release (each control: the one fact set right turns the call ok)');

-- D10b (#39, the fourth evidence shape). C consecutive, B swap onto C's row, B2 swap onto B's row; BOTH older requests C and B are released while B2 runs. The borrow row (B released: the ledger owner) and the chain row
-- (C released: the predecessor) are both keyed by B2, and neither alone proves the return (the third shape needs C's live posting, the second needs B's). Used to be held (EWL01: hold + notice) in either release order.
-- Order C then B: C's capture still sees B's posting. Order B then C: B's posting is gone when C is released, so the capture must keep the chain row on the strength of the borrow row alone.
select pg_temp.mk(9010, 'on_duty', pg_temp.d(100)); select pg_temp.mkco(3910, 9010, -3, -2); select pg_temp.mkdo(3911, 9010, 'swap_day_off', -1); select pg_temp.mkdo(3912, 9010, 'swap_day_off', 0); select pg_temp.expire(9010);
select pg_temp.rvq_on(3910, 9010, 'cancelled'); insert into t_x select 'd10b_rv1', v from rvq; select pg_temp.rvq_off();
select pg_temp.rvq_on(3911, 9010, 'cancelled'); insert into t_x select 'd10b_rv2', v from rvq; select pg_temp.rvq_off();
select is(pg_temp.cpn(3912, 9010) || ':' || pg_temp.dg(3912, 9010), 'defer:defer', '#39 D10b (written in this transaction): the combined shape answers defer through the chain proof and the dispatcher (the ledger row belongs to this transaction: held)');
update public.licence_applied_ops set applied_txid = applied_txid - 1 where employee_id = pg_temp.g(9010);
select is(pg_temp.evn(3912, 'chain') || ':' || pg_temp.evn(3912, 'borrow') || ':' || pg_temp.cpn(3912, 9010) || ':' || coalesce(pg_temp.cp(3912, 9010, true), 'NULL') || ':' || pg_temp.dg(3912, 9010), '1:1:ok:ok:ok',
  '#39 D10b (C released, then B): the return of the last swap is proven when both older requests were released (the chain row of C and the borrow row of B together stand in for both gone postings)');

select pg_temp.mk(9011, 'on_duty', pg_temp.d(100)); select pg_temp.mkco(3913, 9011, -3, -2); select pg_temp.mkdo(3914, 9011, 'swap_day_off', -1); select pg_temp.mkdo(3915, 9011, 'swap_day_off', 0); select pg_temp.expire(9011);
select pg_temp.rvq_on(3914, 9011, 'cancelled'); insert into t_x select 'd10b_rv3', v from rvq; select pg_temp.rvq_off();
select pg_temp.rvq_on(3913, 9011, 'cancelled'); insert into t_x select 'd10b_rv4', v from rvq; select pg_temp.rvq_off();
update public.licence_applied_ops set applied_txid = applied_txid - 1 where employee_id = pg_temp.g(9011);
select is(pg_temp.evn(3915, 'chain') || ':' || pg_temp.evn(3915, 'borrow') || ':' || pg_temp.cpn(3915, 9011) || ':' || coalesce(pg_temp.cp(3915, 9011, true), 'NULL') || ':' || pg_temp.dg(3915, 9011), '1:1:ok:ok:ok',
  '#39 D10b (B released, then C): the same proof when the ledger owner went first (C''s capture kept the chain row although B''s posting was already deleted)');

-- D10c (#39, the combined shape is bound). (link) a chain row whose predecessor request is not the one the superseded ledger row names (an unrelated lender) is refused, the same fixture with the row as captured is ok.
-- (capture) with no borrow row for the survivor, releasing C after B leaves no chain row at all (nothing stands in for the deleted owner posting), where the control fixture, with its borrow row, keeps one.
select pg_temp.mk(9012, 'on_duty', pg_temp.d(100)); select pg_temp.mkco(3916, 9012, -3, -2); select pg_temp.mkdo(3917, 9012, 'swap_day_off', -1); select pg_temp.mkdo(3918, 9012, 'swap_day_off', 0); select pg_temp.expire(9012);
select pg_temp.rvq_on(3916, 9012, 'cancelled'); insert into t_x select 'd10c_rv1', v from rvq; select pg_temp.rvq_off();
select pg_temp.rvq_on(3917, 9012, 'cancelled'); insert into t_x select 'd10c_rv2', v from rvq; select pg_temp.rvq_off();
update public.licence_applied_ops set applied_txid = applied_txid - 1 where employee_id = pg_temp.g(9012);
insert into t_x values ('d10c_ctl', pg_temp.cpn(3918, 9012));
update public.licence_dayoff_released_lenders set lender_request_id = pg_temp.q(3917) where shape = 'chain' and survivor_request_id = pg_temp.q(3918);
select is((select v from t_x where k = 'd10c_ctl') || ':' || pg_temp.cpn(3918, 9012), 'ok:NULL', '#39 D10c (link): a chain row naming another request than the superseded ledger row''s is refused (control with the row as captured: ok)');
select pg_temp.mk(9013, 'on_duty', pg_temp.d(100)); select pg_temp.mkco(3919, 9013, -3, -2); select pg_temp.mkdo(3920, 9013, 'swap_day_off', -1); select pg_temp.mkdo(3921, 9013, 'swap_day_off', 0); select pg_temp.expire(9013);
select pg_temp.rvq_on(3920, 9013, 'cancelled'); insert into t_x select 'd10c_rv3', v from rvq; select pg_temp.rvq_off();
delete from public.licence_dayoff_released_lenders where shape = 'borrow' and survivor_request_id = pg_temp.q(3921);
select pg_temp.rvq_on(3919, 9013, 'cancelled'); insert into t_x select 'd10c_rv4', v from rvq; select pg_temp.rvq_off();
update public.licence_applied_ops set applied_txid = applied_txid - 1 where employee_id = pg_temp.g(9013);
select is(pg_temp.evn(3921, 'chain') || ':' || pg_temp.evn(3921, 'borrow') || ':' || pg_temp.cpn(3921, 9013) || ':' || pg_temp.dg(3921, 9013), '0:0:NULL:unproven',
  '#39 D10c (capture): C released after B with no borrow row for the survivor leaves no chain row and the return stays held (the capture does not invent evidence for a deleted owner posting)');

-- D10d (#39, R3-B1 for the combined shape: a capture that commits after the revoke). Both older requests are released by a status-only update (their movements stay), so the evidence names two movements that can
-- still change. Simulated as D13 does: the retained movement is cancelled (the revoke deletes the evidence naming it and records the id), the saved evidence is put back, and the movement flips back to live.
-- (middle) B's movement: the borrow row names it. (predecessor) C's movement: the chain row names it. Each fixture reads 'ok' first; afterwards only the durable revoke record can refuse the return.
select pg_temp.mk(9014, 'on_duty', pg_temp.d(100)); select pg_temp.mkco(3925, 9014, -3, -2); select pg_temp.mkdo(3926, 9014, 'swap_day_off', -1); select pg_temp.mkdo(3927, 9014, 'swap_day_off', 0); select pg_temp.expire(9014);
insert into t_x values ('d10d_mv1', pg_temp.mvof(3926)::text), ('d10d_rs1', (select review_status from public.guard_movement_reports where id = pg_temp.mvof(3926)));
select pg_temp.rel(3925); select pg_temp.rel(3926);
update public.licence_applied_ops set applied_txid = applied_txid - 1 where employee_id = pg_temp.g(9014);
create temp table d10d_ev1 as select * from public.licence_dayoff_released_lenders where employee_id = pg_temp.g(9014);
insert into t_x values ('d10d_ctl1', pg_temp.evn(3927, 'chain') || ':' || pg_temp.evn(3927, 'borrow') || ':' || pg_temp.cpn(3927, 9014) || ':' || pg_temp.dg(3927, 9014));
update public.guard_movement_reports set review_status = 'cancelled' where id = (select v::uuid from t_x where k = 'd10d_mv1');
insert into public.licence_dayoff_released_lenders select * from d10d_ev1 on conflict do nothing;
update public.guard_movement_reports set review_status = (select v from t_x where k = 'd10d_rs1') where id = (select v::uuid from t_x where k = 'd10d_mv1');
select is((select v from t_x where k = 'd10d_ctl1') || '|' || pg_temp.evn(3927, 'chain') || ':' || pg_temp.evn(3927, 'borrow') || ':' || pg_temp.cpn(3927, 9014) || ':' || pg_temp.dg(3927, 9014), '1:1:ok:ok|1:1:NULL:unproven',
  '#39 D10d (middle): the borrow evidence committed after the cancel of the released owner''s movement revoked it, then the movement flipped back: both rows are present and the return is refused at use time (control before: ok)');
select pg_temp.mk(9015, 'on_duty', pg_temp.d(100)); select pg_temp.mkco(3928, 9015, -3, -2); select pg_temp.mkdo(3929, 9015, 'swap_day_off', -1); select pg_temp.mkdo(3930, 9015, 'swap_day_off', 0); select pg_temp.expire(9015);
insert into t_x values ('d10d_mv2', pg_temp.mvof(3928)::text), ('d10d_rs2', (select review_status from public.guard_movement_reports where id = pg_temp.mvof(3928)));
select pg_temp.rel(3928); select pg_temp.rel(3929);
update public.licence_applied_ops set applied_txid = applied_txid - 1 where employee_id = pg_temp.g(9015);
create temp table d10d_ev2 as select * from public.licence_dayoff_released_lenders where employee_id = pg_temp.g(9015);
insert into t_x values ('d10d_ctl2', pg_temp.evn(3930, 'chain') || ':' || pg_temp.evn(3930, 'borrow') || ':' || pg_temp.cpn(3930, 9015) || ':' || pg_temp.dg(3930, 9015));
update public.guard_movement_reports set review_status = 'cancelled' where id = (select v::uuid from t_x where k = 'd10d_mv2');
insert into public.licence_dayoff_released_lenders select * from d10d_ev2 on conflict do nothing;
update public.guard_movement_reports set review_status = (select v from t_x where k = 'd10d_rs2') where id = (select v::uuid from t_x where k = 'd10d_mv2');
select is((select v from t_x where k = 'd10d_ctl2') || '|' || pg_temp.evn(3930, 'chain') || ':' || pg_temp.evn(3930, 'borrow') || ':' || pg_temp.cpn(3930, 9015) || ':' || pg_temp.dg(3930, 9015), '1:1:ok:ok|1:1:NULL:unproven',
  '#39 D10d (predecessor): the chain evidence committed after the cancel of the released predecessor''s movement revoked it, then the movement flipped back: both rows are present and the return is refused at use time (control before: ok)');

-- D11 (R1-B1: the retained lender / predecessor movement is read at use time). A status-only release (the owner UPDATE; the restricted admin's undo of E3) keeps the lender's movement, so the evidence names a movement
-- that can still change. Allow (control before each step): E3 and D9 above are the 'ok' side (a retained live movement). Deny: a Deployment editor then cancels, un-applies or re-assigns the retained movement while the
-- guard stays on the newer day-off: the return is held (unproven) / NULL, exactly as the un-released K1 / K2 refuse it, instead of returning an expired-licence guard to duty.
select pg_temp.mk(972, 'on_duty', pg_temp.d(100)); select pg_temp.mkdo(3060, 972, 'swap_day_off', -1); select pg_temp.mkdo(3061, 972, 'swap_day_off', 0); select pg_temp.expire(972);
select pg_temp.rel(3060);
insert into t_x values ('d11a_ctl', pg_temp.evn(3061, 'borrow') || ':' || pg_temp.dg(3061, 972));
update public.guard_movement_reports set review_status = 'cancelled' where id = pg_temp.mvof(3060);
select is((select v from t_x where k = 'd11a_ctl') || '|' || pg_temp.dg(3061, 972), '1:ok|unproven', '#3123 D11a (borrow): the retained lender movement cancelled after the status-only release: the evidence is not used (control before: ok)');
select pg_temp.mk(973, 'on_duty', pg_temp.d(100)); select pg_temp.mkdo(3062, 973, 'swap_day_off', -1); select pg_temp.mkdo(3063, 973, 'swap_day_off', 0); select pg_temp.expire(973);
select pg_temp.rel(3062);
insert into t_x values ('d11b_ctl', pg_temp.evn(3063, 'borrow') || ':' || pg_temp.dg(3063, 973));
update public.guard_movement_reports set applied_to_status = false where id = pg_temp.mvof(3062);
insert into t_x values ('d11b_off', pg_temp.dg(3063, 973));
update public.guard_movement_reports set applied_to_status = true where id = pg_temp.mvof(3062);
select is((select v from t_x where k = 'd11b_ctl') || '|' || (select v from t_x where k = 'd11b_off') || '|' || pg_temp.dg(3063, 973) || ':' || pg_temp.evn(3063, 'borrow'), '1:ok|unproven|unproven:0',
  '#3123 D11b (borrow): the retained lender movement un-applied after the status-only release: the evidence is not used, and applying it again does not restore it (the evidence row is gone; control before: ok)');
select pg_temp.mk(974, 'on_duty', pg_temp.d(100)); select pg_temp.mk(976, 'on_duty', pg_temp.d(100)); select pg_temp.mkdo(3064, 974, 'swap_day_off', -1); select pg_temp.mkdo(3065, 974, 'swap_day_off', 0); select pg_temp.expire(974);
select pg_temp.rel(3064);
insert into t_x values ('d11c_ctl', pg_temp.evn(3065, 'borrow') || ':' || pg_temp.dg(3065, 974));
update public.guard_movement_reports set guard_id = pg_temp.g(976) where id = pg_temp.mvof(3064);
select is((select v from t_x where k = 'd11c_ctl') || '|' || pg_temp.dg(3065, 974), '1:ok|unproven', '#3123 D11c (borrow): the retained lender movement re-assigned to another guard after the status-only release: the evidence is not used (control before: ok)');
select pg_temp.mk(975, 'on_duty', pg_temp.d(100)); select pg_temp.mkco(3066, 975, -1, 0); select pg_temp.mkdo(3067, 975, 'swap_day_off', 0); select pg_temp.expire(975);
select pg_temp.rel(3066);
update public.licence_applied_ops set applied_txid = applied_txid - 1 where employee_id = pg_temp.g(975);
insert into t_x values ('d11d_ctl', pg_temp.evn(3067, 'chain') || ':' || pg_temp.cpn(3067, 975));
update public.guard_movement_reports set review_status = 'cancelled' where id = pg_temp.mvof(3066);
select is((select v from t_x where k = 'd11d_ctl') || '|' || pg_temp.cpn(3067, 975), '1:ok|NULL', '#3123 D11d (chain): the retained predecessor movement cancelled after the status-only release: the chain evidence is not used (control before: ok)');

-- D11e (R2-B2, delete in a LATER transaction). The wrapper's own delete (E1: same transaction as the release) keeps the evidence; a Deployment editor's delete of a retained lender movement afterwards (gm_delete_movement,
-- another transaction: the capture is backdated one transaction here, as applied_txid is above) must not read as the wrapper's: held.
select pg_temp.mk(977, 'on_duty', pg_temp.d(100)); select pg_temp.mkdo(3068, 977, 'swap_day_off', -1); select pg_temp.mkdo(3069, 977, 'swap_day_off', 0); select pg_temp.expire(977);
select pg_temp.rel(3068);
update public.licence_dayoff_released_lenders set captured_txid = captured_txid - 1 where employee_id = pg_temp.g(977);
insert into t_x values ('d11e_ctl', pg_temp.evn(3069, 'borrow') || ':' || pg_temp.dg(3069, 977));
delete from public.guard_movement_reports where id = pg_temp.mvof(3068);
select is((select v from t_x where k = 'd11e_ctl') || '|' || pg_temp.dg(3069, 977) || ':' || pg_temp.evn(3069, 'borrow'), '1:ok|unproven:0', '#3123 D11e (borrow): the retained lender movement deleted by a later transaction than the capture: the evidence is revoked, not read as the wrapper''s delete (control before: ok)');

-- D12 (R3-B2: a re-key of the retained movement). After a status-only release a Deployment editor clears the cancelled request's link and changes the retained lender movement's id: the old id now reads as
-- "the wrapper deleted it", so the evidence must go with the old id (the re-key is a revoke, as the tombstone trigger of 20270117100500 treats it).
select pg_temp.mk(978, 'on_duty', pg_temp.d(100)); select pg_temp.mkdo(3070, 978, 'swap_day_off', -1); select pg_temp.mkdo(3071, 978, 'swap_day_off', 0); select pg_temp.expire(978);
insert into t_x values ('d12_mv', pg_temp.mvof(3070)::text);
select pg_temp.rel(3070);
insert into t_x values ('d12_ctl', pg_temp.evn(3071, 'borrow') || ':' || pg_temp.dg(3071, 978));
update public.guard_requests set materialized_movement_id = null where id = pg_temp.q(3070);
update public.guard_movement_reports set id = gen_random_uuid() where id = (select v::uuid from t_x where k = 'd12_mv');
select is((select v from t_x where k = 'd12_ctl') || '|' || pg_temp.dg(3071, 978) || ':' || pg_temp.evn(3071, 'borrow'), '1:ok|unproven:0', '#3123 D12 (borrow): the retained lender movement re-keyed after the status-only release: the evidence is revoked, not read as the wrapper''s delete (control before: ok)');

-- D13 (R3-B1: a capture that commits after the revoke). The cancel of the retained lender movement revokes the evidence; a release that ran concurrently (its snapshot still saw the movement live) commits its evidence
-- AFTER that revoke, and a later flip back makes the movement live again. Simulated: the evidence row is put back after the cancel, then the movement flips back to its review status. The durable fact the cancel left
-- behind (licence_dayoff_revoked_movements) refuses it at use time.
select pg_temp.mk(979, 'on_duty', pg_temp.d(100)); select pg_temp.mkdo(3072, 979, 'swap_day_off', -1); select pg_temp.mkdo(3073, 979, 'swap_day_off', 0); select pg_temp.expire(979);
insert into t_x values ('d13_mv', pg_temp.mvof(3072)::text), ('d13_rs', (select review_status from public.guard_movement_reports where id = pg_temp.mvof(3072)));
select pg_temp.rel(3072);
create temp table d13_ev as select * from public.licence_dayoff_released_lenders where employee_id = pg_temp.g(979);
insert into t_x values ('d13_ctl', pg_temp.evn(3073, 'borrow') || ':' || pg_temp.dg(3073, 979));
update public.guard_movement_reports set review_status = 'cancelled' where id = (select v::uuid from t_x where k = 'd13_mv');
insert into public.licence_dayoff_released_lenders select * from d13_ev;
update public.guard_movement_reports set review_status = (select v from t_x where k = 'd13_rs') where id = (select v::uuid from t_x where k = 'd13_mv');
select is((select v from t_x where k = 'd13_ctl') || '|' || pg_temp.evn(3073, 'borrow') || ':' || pg_temp.dg(3073, 979), '1:ok|1:unproven', '#3123 D13 (borrow): evidence committed after the cancel of its lender movement revoked, then the movement flipped back: the evidence is present but refused at use time (control before: ok)');

-- D14 (R3-B3: the exemption is the restore wrapper's own delete, not any delete in the capturing transaction). A status-only release and a separate gm_delete_movement of the retained lender movement in ONE
-- transaction (a super admin): the delete is not the wrapper's, so it revokes. The wrapper's own delete (E1, authenticated) keeps its evidence.
create function pg_temp.gdel(p_mv uuid) returns text language plpgsql as $f$
declare r jsonb;
begin
  perform pg_temp.as_user('a8a8a8a8-0000-4000-8000-0000000000a1');
  set local role authenticated;
  r := public.gm_delete_movement(p_mv);
  reset role;
  return r ->> 'status';
end $f$;
select pg_temp.mk(980, 'on_duty', pg_temp.d(100)); select pg_temp.mkdo(3074, 980, 'swap_day_off', -1); select pg_temp.mkdo(3075, 980, 'swap_day_off', 0); select pg_temp.expire(980);
insert into t_x values ('d14_mv', pg_temp.mvof(3074)::text);
select pg_temp.rel(3074);
insert into t_x values ('d14_ctl', pg_temp.evn(3075, 'borrow') || ':' || pg_temp.dg(3075, 980));
insert into t_x values ('d14_del', pg_temp.gdel((select v::uuid from t_x where k = 'd14_mv')));
select pg_temp.setcl('');
select is((select v from t_x where k = 'd14_ctl') || ':' || (select v from t_x where k = 'd14_del') || '|' || pg_temp.dg(3075, 980) || ':' || pg_temp.evn(3075, 'borrow'), '1:ok:deleted|unproven:0', '#3123 D14 (borrow): a status-only release and gm_delete_movement of the retained lender movement in ONE transaction: the evidence is revoked (control before: ok)');

-- D15 (R4-B2: a retyped lender movement). gm_edit_movement lets an editor retype a live swap_day_off (a type-only edit keeps its posting), and neither reader reads the movement's type. A release whose capture
-- committed after the cancel's revoke (simulated as in D13: the evidence row put back) must stay dead after a flip back, whatever type the movement had when it was cancelled: the durable record is kept for
-- every movement that was live and leaves the live state, not only for a day-off type.
select pg_temp.mk(981, 'on_duty', pg_temp.d(100)); select pg_temp.mkdo(3076, 981, 'swap_day_off', -1); select pg_temp.mkdo(3077, 981, 'swap_day_off', 0); select pg_temp.expire(981);
insert into t_x values ('d15_mv', pg_temp.mvof(3076)::text), ('d15_rs', (select review_status from public.guard_movement_reports where id = pg_temp.mvof(3076)));
select pg_temp.rel(3076);
create temp table d15_ev as select * from public.licence_dayoff_released_lenders where employee_id = pg_temp.g(981);
insert into t_x values ('d15_ctl', pg_temp.evn(3077, 'borrow') || ':' || pg_temp.dg(3077, 981));
update public.guard_movement_reports set movement_type = 'on_vacation_leave' where id = (select v::uuid from t_x where k = 'd15_mv');
update public.guard_movement_reports set review_status = 'cancelled' where id = (select v::uuid from t_x where k = 'd15_mv');
insert into public.licence_dayoff_released_lenders select * from d15_ev;
update public.guard_movement_reports set movement_type = 'swap_day_off', review_status = (select v from t_x where k = 'd15_rs') where id = (select v::uuid from t_x where k = 'd15_mv');
select is((select v from t_x where k = 'd15_ctl') || '|' || pg_temp.evn(3077, 'borrow') || ':' || pg_temp.dg(3077, 981), '1:ok|1:unproven', '#3123 D15 (borrow): the retained lender movement retyped, cancelled (its evidence committed after that revoke) and flipped back: the evidence is refused at use time (control before: ok)');

-- D16 (R4-B1: only the restore wrapper's own delete keeps the evidence). A Deployment editor's DIRECT delete of the retained lender movement after a status-only release, in the capturing transaction, is not the
-- wrapper's (E1 above, through the real RPC, keeps its evidence): it revokes and records the movement.
select pg_temp.mk(982, 'on_duty', pg_temp.d(100)); select pg_temp.mkdo(3078, 982, 'swap_day_off', -1); select pg_temp.mkdo(3079, 982, 'swap_day_off', 0); select pg_temp.expire(982);
insert into t_x values ('d16_mv', pg_temp.mvof(3078)::text);
select pg_temp.rel(3078);
insert into t_x values ('d16_ctl', pg_temp.evn(3079, 'borrow') || ':' || pg_temp.dg(3079, 982));
-- #2900 PR 8: an editor no longer has a DELETE grant, so the direct delete is a 42501 and the evidence and the movement stay exactly as they were. The revoke-by-a-non-wrapper-delete rule itself is proven
-- for the deletes that still exist: the super admin's gm_delete_movement (D14) and the owner-level delete (D11e, D17).
select pg_temp.as_user('a8a8a8a8-0000-4000-8000-0000000000a1'); set local role authenticated;
select throws_ok($$delete from public.guard_movement_reports where id = (select v::uuid from t_x where k = 'd16_mv')$$, '42501', 'permission denied for table guard_movement_reports',
  '#3123 D16 (PR 8): a DIRECT editor-role delete of the retained lender movement is refused (42501)');
reset role;
select pg_temp.setcl('');
select is((select v from t_x where k = 'd16_ctl') || '|' || pg_temp.dg(3079, 982) || ':' || pg_temp.evn(3079, 'borrow') || ':'
          || (select count(*)::int from public.licence_dayoff_revoked_movements where movement_id = (select v::uuid from t_x where k = 'd16_mv')) || ':'
          || (select count(*)::int from public.guard_movement_reports where id = (select v::uuid from t_x where k = 'd16_mv')), '1:ok|ok:1:0:1',
  '#3123 D16 (borrow): after the refused direct delete the movement is still there, nothing is recorded as revoked and the evidence is untouched (control before: ok)');

-- D17 (R5-B1: caller-written statement text is not the wrapper's frame). PG_CONTEXT repeats the text of the statement a PL/pgSQL block is running, so a DELETE inside an anonymous DO block, written with a multi-line
-- comment that holds a line shaped like the wrapper's frame, would put that line at the start of a context line. The revoke function reads only the LAST line of the context (the outermost frame, which no statement
-- text can precede): an editor-role DO block that releases the lender status-only and deletes the retained movement is not the wrapper's: the evidence is revoked and the movement recorded.
select pg_temp.mk(983, 'on_duty', pg_temp.d(100)); select pg_temp.mkdo(3080, 983, 'swap_day_off', -1); select pg_temp.mkdo(3081, 983, 'swap_day_off', 0); select pg_temp.expire(983);
insert into t_x values ('d17_mv', pg_temp.mvof(3080)::text);
select pg_temp.rel(3080);
insert into t_x values ('d17_ctl', pg_temp.evn(3081, 'borrow') || ':' || pg_temp.dg(3081, 983));
-- #2900 PR 8: the DO block runs as the owner (a session role has no DELETE any more); the revoke judges only the context of the delete, never the role, so the frame-shaped text is still the property under test
select pg_temp.as_user('a8a8a8a8-0000-4000-8000-0000000000a1');
do $d17$
begin
  delete from public.guard_movement_reports where id = (select v::uuid from t_x where k = 'd17_mv') /*
PL/pgSQL function gm_revert_request_restoring_guard(uuid,text,jsonb,jsonb,uuid,uuid,boolean,boolean,text,uuid) line 1 at SQL statement
*/;
end
$d17$;
select pg_temp.setcl('');
select is((select v from t_x where k = 'd17_ctl') || '|' || pg_temp.dg(3081, 983) || ':' || pg_temp.evn(3081, 'borrow') || ':'
          || (select count(*)::int from public.licence_dayoff_revoked_movements where movement_id = (select v::uuid from t_x where k = 'd17_mv')), '1:ok|unproven:0:1',
  '#3123 D17 (borrow): a status-only release and an owner-level DO block deleting the retained lender movement with a frame-shaped line in its statement text, in ONE transaction: the evidence is revoked and the movement recorded (control before: ok)');

-- ---- catalog -------------------------------------------------------------------------------------------------------------------------------------------
select is((select count(*)::int from unnest(array['anon', 'authenticated', 'service_role']) r(r) where has_table_privilege(r.r, 'public.licence_dayoff_released_lenders', 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER'))
          + (select count(*)::int from pg_class c, aclexplode(coalesce(c.relacl, acldefault('r', c.relowner))) a where c.oid = 'public.licence_dayoff_released_lenders'::regclass and a.grantee = 0)
          + (select count(*)::int from pg_policy where polrelid = 'public.licence_dayoff_released_lenders'::regclass), 0, '#3123 ACL: no session role or PUBLIC holds a privilege on the evidence table and it has no policy');
select is((select c.relrowsecurity and not exists (select 1 from pg_depend d join pg_class s on s.oid = d.objid and s.relkind = 'S' where d.refobjid = c.oid) from pg_class c where c.oid = 'public.licence_dayoff_released_lenders'::regclass), true, '#3123 ACL: RLS is on and the table owns no sequence (natural key)');
set local role authenticated;
select throws_ok($$select count(*) from public.licence_dayoff_released_lenders$$, '42501', null, '#3123 deny: authenticated cannot read the evidence table');
select throws_ok($$insert into public.licence_dayoff_released_lenders (shape, employee_id, lender_request_id, lender_movement_id, ledger_op_id, survivor_request_id, survivor_movement_id) values ('borrow', gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), 1, gen_random_uuid(), gen_random_uuid())$$, '42501', null, '#3123 deny: authenticated cannot insert an evidence row');
reset role;
set local role service_role;
select throws_ok($$select count(*) from public.licence_dayoff_released_lenders$$, '42501', null, '#3123 deny: service_role cannot read the evidence table');
reset role;
select ok((select count(*) from public.licence_dayoff_released_lenders) > 0, '#3123 allow: the owner reads the evidence table (it holds the rows of the fixtures above)');
select is((select p.prosecdef and p.proconfig @> array['search_path=public, pg_catalog, pg_temp'] from pg_proc p where p.oid = 'public.licence_dayoff_release_capture()'::regprocedure), true, '#3123 catalog: the capture function is SECURITY DEFINER with its search_path pinned');
select is((select t.tgenabled::text || ':' || p.proname from pg_trigger t join pg_proc p on p.oid = t.tgfoid where t.tgrelid = 'public.guard_requests'::regclass and t.tgname = 'guard_requests_licence_release_capture'), 'O:licence_dayoff_release_capture',
  '#3123 catalog: the capture trigger is enabled and calls the capture function');
select is((select t.tgname from pg_trigger t where t.tgrelid = 'public.guard_requests'::regclass and not t.tgisinternal and (t.tgtype & 2) = 0 and (t.tgtype & 16) = 16 order by t.tgname collate "C" limit 1), 'guard_requests_licence_release_capture',
  '#3123 catalog: the capture trigger fires FIRST among the AFTER UPDATE row triggers, before guard_requests_postings_invalidate drops the lender''s posting row');
-- the order the capture relies on in the release RPC (owned by #3122: not md5-pinned): the guard's write, then the request's status UPDATE, then the movement DELETE
select is((select strpos(p.prosrc, 'UPDATE public.employees e SET status = v_dst') > 0
              and strpos(p.prosrc, 'UPDATE public.employees e SET status = v_dst') < strpos(p.prosrc, 'UPDATE public.guard_requests r SET %s')
              and strpos(p.prosrc, 'UPDATE public.guard_requests r SET %s') < strpos(p.prosrc, 'DELETE FROM public.guard_movement_reports m WHERE m.id = v_mid')
            from pg_proc p where p.pronamespace = 'public'::regnamespace and p.proname = 'gm_revert_request_restoring_guard'), true,
  '#3123 catalog: gm_revert_request_restoring_guard writes the guard, then the request status, then deletes the movement (the capture reads the posting row and the live movement at the status UPDATE)');

-- T29 (Fable P2, deny, permanent). Failure caught: a later migration adding a second writer of guard_request_postings, which could bind a pre-existing standalone swap to a request and forge a record that hides it.
-- The materializer is the only function that writes the posting table (the invalidation DELETEs do not match).
select is((select count(*)::int from pg_proc p join pg_namespace n on n.oid = p.pronamespace
            where n.nspname not in ('pg_catalog', 'information_schema') and n.nspname !~ '^pg_(temp|toast)'
              and p.prosrc ~* '(insert\s+into|update|merge\s+into|copy)\s+("?public"?\s*\.\s*)?"?guard_request_postings"?\y'
              and p.oid <> 'public.materialize_one_request(uuid,text)'::regprocedure), 0,
  '#3115 T29: no function other than materialize_one_request writes guard_request_postings');

-- T29 twin (#3123, permanent). Failure caught: a second writer of the evidence table, which could record a lender and prove a return that was never borrowed from. Only the capture trigger function writes it.
select is((select count(*)::int from pg_proc p join pg_namespace n on n.oid = p.pronamespace
            where n.nspname not in ('pg_catalog', 'information_schema') and n.nspname !~ '^pg_(temp|toast)'
              and p.prosrc ~* '(insert\s+into|update|merge\s+into|copy|delete\s+from|truncate(\s+table)?)\s+(only\s+)?("?public"?\s*\.\s*)?"?licence_dayoff_released_lenders"?\y'
              and p.oid not in ('public.licence_dayoff_release_capture()'::regprocedure, 'public.licence_dayoff_release_revoke()'::regprocedure)), 0,
  '#3123 T29 twin: no function other than licence_dayoff_release_capture and licence_dayoff_release_revoke writes licence_dayoff_released_lenders');

-- T29 tombstone (#3123, permanent). Failure caught: a second writer of licence_dayoff_revoked_movements, which could list a live lender movement as revoked (or a second deleter, un-list one) and so switch the evidence off or on. Only the revoke trigger function writes it.
select is((select count(*)::int from pg_proc p join pg_namespace n on n.oid = p.pronamespace
            where n.nspname not in ('pg_catalog', 'information_schema') and n.nspname !~ '^pg_(temp|toast)'
              and p.prosrc ~* '(insert\s+into|update|merge\s+into|copy|delete\s+from|truncate(\s+table)?)\s+(only\s+)?("?public"?\s*\.\s*)?"?licence_dayoff_revoked_movements"?\y'
              and p.oid <> 'public.licence_dayoff_release_revoke()'::regprocedure), 0,
  '#3123 T29 tombstone: no function other than licence_dayoff_release_revoke writes licence_dayoff_revoked_movements');
select is((select count(*)::int from unnest(array['anon', 'authenticated', 'service_role']) r(r) where has_table_privilege(r.r, 'public.licence_dayoff_revoked_movements', 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER'))
          + (select count(*)::int from pg_class c, aclexplode(coalesce(c.relacl, acldefault('r', c.relowner))) a where c.oid = 'public.licence_dayoff_revoked_movements'::regclass and a.grantee = 0)
          + (select count(*)::int from pg_policy where polrelid = 'public.licence_dayoff_revoked_movements'::regclass)
          + (select (not c.relrowsecurity)::int from pg_class c where c.oid = 'public.licence_dayoff_revoked_movements'::regclass), 0, '#3123 ACL: no session role or PUBLIC holds a privilege on the revoked-movements table, it has no policy and RLS is on');

-- ======================================================================================================================
-- 14. #3116 + #3124 (migration 20270126100000_undo_leave_transfer_keeps_newer.sql): undoing a vacation, a swap / consecutive day-off or a transfer keeps what a NEWER request still holds today
-- ======================================================================================================================
-- Rule: the guard keeps the status of the LATEST still-holding request (applied order = the linked movement's application) and the store a newer approved transfer set. Mode 'report' except the licence block.
-- Labels per assertion (the plan's failing-first rule): BUG / CHANGE are red on main, deny / regression / control are green on main. Fixtures insert movements in the applied order each case states.
-- Fixtures: guards 5001-5051, requests 5001-5061 (status) and 5100-5138 (store, licence); D4 is a terminated store. The starred cases run both transitions (approved -> cancelled and approved -> pending).
update public.licence_posting_settings set mode = 'report' where id;
select pg_temp.setcl('');
insert into public.detachments (id, name, area, city, client_id, start_date) values ('d8d8d8d8-0000-4000-8000-000000000005', 'pgTAP LGR D5 open', 'NCR', 'Pgtap City', 'c8c8c8c8-0000-4000-8000-000000000001', '2025-01-01');
insert into public.detachments (id, name, area, city, client_id, start_date, status, end_date)
values ('d8d8d8d8-0000-4000-8000-000000000004', 'pgTAP LGR D4 closed', 'NCR', 'Pgtap City', 'c8c8c8c8-0000-4000-8000-000000000001', '2025-01-01', 'terminated', pg_temp.d(-30));
create function pg_temp.dt(n int) returns uuid language sql immutable as $f$ select ('d8d8d8d8-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid $f$;
create function pg_temp.mkg(n int, p_store int default 1) returns void language sql as $f$
  insert into public.employees (id, employee_type, status, detachment_id, license_expiry_date) values (pg_temp.g(n), 'guard', 'on_duty', pg_temp.dt(p_store), pg_temp.d(100)) $f$;
-- an approved vacation request (p_start .. p_end days from today), posted through the real materialize path
create function pg_temp.mkvl(p_rq int, p_gd int, p_start int, p_end int) returns void language plpgsql as $f$
begin
  insert into public.guard_requests (id, request_type, status, subject_guard_id, filing_supervisor_id, detachment_id, start_date, end_date, date_submitted, approved_by, approved_at)
  values (pg_temp.q(p_rq), 'vacation_leave', 'approved', pg_temp.g(p_gd), 'a8a8a8a8-0000-4000-8000-0000000000a3', pg_temp.dt(1), pg_temp.d(p_start), pg_temp.d(p_end), pg_temp.d(p_start - 3),
          'a8a8a8a8-0000-4000-8000-0000000000a1', now());
  perform public.materialize_one_request(pg_temp.q(p_rq), 'cron');
end $f$;
-- an approved transfer from store p_home to store p_dest, posted through the real materialize path
create function pg_temp.mktr(p_rq int, p_gd int, p_home int, p_dest int, p_start int default 0) returns void language plpgsql as $f$
begin
  insert into public.guard_requests (id, request_type, status, subject_guard_id, filing_supervisor_id, detachment_id, admin_assigned_detachment_id, start_date, end_date, date_submitted, approved_by, approved_at)
  values (pg_temp.q(p_rq), 'transfer', 'approved', pg_temp.g(p_gd), 'a8a8a8a8-0000-4000-8000-0000000000a3', pg_temp.dt(p_home), pg_temp.dt(p_dest), pg_temp.d(p_start), null, pg_temp.d(p_start - 3),
          'a8a8a8a8-0000-4000-8000-0000000000a1', now());
  perform public.materialize_one_request(pg_temp.q(p_rq), 'cron');
end $f$;
-- the real revert RPC as the editor; the store a transfer restores to is derived (its own detachment_id), the others none (#2900 PR 4)
create function pg_temp.rvt(p_rq int, p_gd int, p_to text, p_unassign boolean default false) returns jsonb language plpgsql as $f$
begin
  return public.gm_revert_request_bound(pg_temp.q(p_rq), 'approved',
    case p_to when 'pending' then jsonb_build_object('status', 'pending', 'approved_at', null, 'approved_by', null)
              else jsonb_build_object('status', 'cancelled', 'cancelled_at', now()) end,
    jsonb_build_object('reason', 'pgtap'), p_unassign, null,
    p_expected_movement_id => (select r.materialized_movement_id from public.guard_requests r where r.id = pg_temp.q(p_rq)), p_expected_restore_det => (select case when r2.request_type = 'transfer' then r2.detachment_id end from public.guard_requests r2 where r2.id = pg_temp.q(p_rq)));
exception when others then
  return jsonb_build_object('sqlstate', sqlstate);
end $f$;
-- reply status [/ reason] : the guard's status@store digit ('-' = no store) : the request's status
create function pg_temp.out(p_rq int, p_gd int, p_to text, p_unassign boolean default false) returns text language plpgsql as $f$
declare r jsonb := pg_temp.rvt(p_rq, p_gd, p_to, p_unassign);
begin
  return coalesce(r->>'status', 'ERR' || coalesce(r->>'sqlstate', '')) || coalesce('/' || (r->>'reason'), '') || ':'
    || (select e.status || '@' || coalesce(right(e.detachment_id::text, 1), '-') from public.employees e where e.id = pg_temp.g(p_gd)) || ':'
    || (select q.status from public.guard_requests q where q.id = pg_temp.q(p_rq));
end $f$;
create function pg_temp.gst(p_gd int) returns text language sql as $f$ select e.status || '@' || coalesce(right(e.detachment_id::text, 1), '-') from public.employees e where e.id = pg_temp.g(p_gd) $f$;
-- a standalone (Movements-page) movement of guard p_gd for today, applied, no request behind it
create function pg_temp.mksx(p_gd int, p_type text) returns uuid language sql as $f$
  insert into public.guard_movement_reports (submitted_by, guard_id, detachment_id, movement_type, effective_date, expected_return, notes, review_status, applied_to_status)
  values ('a8a8a8a8-0000-4000-8000-0000000000a3', pg_temp.g(p_gd), pg_temp.dt(1), p_type, pg_temp.d(0), pg_temp.d(0), null, 'acknowledged', true) returning id $f$;

-- ---- STATUS ---------------------------------------------------------------------------------------------------------------------------------------------
-- U1* (BUG). Failure caught: V1 then V2 both cover today; undoing V1 put the guard on duty (the helper only knew swap / consecutive requests) although V2 is still approved and applied.
select pg_temp.mkg(5001); select pg_temp.mkvl(5001, 5001, -1, 2); select pg_temp.mkvl(5002, 5001, 0, 3);
select pg_temp.mkg(5002); select pg_temp.mkvl(5003, 5002, -1, 2); select pg_temp.mkvl(5004, 5002, 0, 3);
-- U2 (deny, and one BUG clause). Failure caught: an over-broad rule keeping a vacation that no longer holds: the other vacation ended yesterday (a), was cancelled (b), was never materialized (c), its movement was cancelled (d), belongs to another guard (e).
-- (f) BUG: the other vacation ends TODAY: it still holds (session time zone UTC, the Manila day is the transaction's).
select pg_temp.mkg(5003); select pg_temp.mkvl(5005, 5003, -1, 2); select pg_temp.mkvl(5006, 5003, -3, -1);
select pg_temp.mkg(5004); select pg_temp.mkvl(5007, 5004, -1, 2); select pg_temp.mkvl(5008, 5004, 0, 3); update public.guard_requests set status = 'cancelled' where id = pg_temp.q(5008);
select pg_temp.mkg(5005); select pg_temp.mkvl(5009, 5005, -1, 2); select pg_temp.mkap(5010, 5005, 'vacation_leave', 0);
select pg_temp.mkg(5006); select pg_temp.mkvl(5011, 5006, -1, 2); select pg_temp.mkvl(5012, 5006, 0, 3); update public.guard_movement_reports set review_status = 'cancelled' where id = pg_temp.mvof(5012);
select pg_temp.mkg(5007); select pg_temp.mkg(5008); select pg_temp.mkvl(5013, 5007, -1, 2); select pg_temp.mkvl(5014, 5008, 0, 3);
select pg_temp.mkg(5009); select pg_temp.mkvl(5015, 5009, -1, 2); select pg_temp.mkvl(5016, 5009, -2, 0);
-- U3 (BUG). Failure caught: a consecutive day-off undone while an earlier vacation covers today put the guard on duty (the helper looked for other swap / consecutive requests only).
select pg_temp.mkg(5010); select pg_temp.mkvl(5017, 5010, -1, 2); select pg_temp.mkco(5018, 5010, -1, 0);
-- U4 (BUG). Failure caught: a swap undone while a LATER covering vacation holds the guard: the guard is on_vacation_leave, not a day-off status, so the helper found no row and wrote on_duty.
select pg_temp.mkg(5011); select pg_temp.mkdo(5019, 5011, 'swap_day_off', 0); select pg_temp.mkvl(5020, 5011, 0, 1);
-- U5 (BUG). Failure caught: a vacation undone while the guard is on a NEWER swap (the swap runs today): on_duty although the swap is still approved and applied.
select pg_temp.mkg(5012); select pg_temp.mkvl(5021, 5012, -1, 2); select pg_temp.mkdo(5022, 5012, 'swap_day_off', 0);
-- U6 (BUG, both orders). Failure caught: V1, C, V2 all cover: undoing V2 must hand the guard to C (the latest still-holding request), undoing V1 must leave the vacation of V2.
select pg_temp.mkg(5013); select pg_temp.mkvl(5023, 5013, -1, 2); select pg_temp.mkco(5024, 5013, -1, 0); select pg_temp.mkvl(5025, 5013, 0, 3);
select pg_temp.mkg(5014); select pg_temp.mkvl(5026, 5014, -1, 2); select pg_temp.mkco(5027, 5014, -1, 0); select pg_temp.mkvl(5028, 5014, 0, 3);
-- U7 (regression). Failure caught: a rule that lets an older vacation win over a LATER transfer: V1, T, V2: undoing V2 leaves the guard on duty at T's store (a transfer sets duty), not back on vacation.
select pg_temp.mkg(5015); select pg_temp.mkvl(5029, 5015, -1, 2); select pg_temp.mktr(5030, 5015, 1, 2); select pg_temp.mkvl(5031, 5015, 0, 3);
-- U8 (BUG, #3124). Failure caught: Tuesday's swap, then a Monday-Tuesday consecutive day-off caught up AFTER it (the guard is on consecutive_day_off): undoing the consecutive day-off on Tuesday wrote on_duty, the swap is still approved.
select pg_temp.mkg(5016); select pg_temp.mkdo(5032, 5016, 'swap_day_off', 0); select pg_temp.mkco(5033, 5016, -1, 0);
-- U9 (BUG, catch-up). Failure caught: a consecutive day-off, then a vacation with the EARLIER start date posted after it: undoing the consecutive day-off must leave the vacation (applied order, not start date).
select pg_temp.mkg(5017); select pg_temp.mkco(5034, 5017, 0, 1); select pg_temp.mkvl(5035, 5017, -2, 1);
-- U10 (control). Failure caught: an undo sending an on-duty guard onto leave: a guard returned to duty by other means stays on duty when a vacation is undone (an undo never puts an on-duty guard on leave).
select pg_temp.mkg(5018); select pg_temp.mkvl(5036, 5018, -1, 2); select pg_temp.mkvl(5037, 5018, 0, 3); update public.employees set status = 'on_duty' where id = pg_temp.g(5018);
-- U11* (BUG, R-1). Failure caught: swap S1, vacation V, swap S2 the same day: undoing S2 answered swap_day_off (any approved swap running today counted) although V was applied after S1 and is the latest holder.
select pg_temp.mkg(5019); select pg_temp.mkdo(5038, 5019, 'swap_day_off', 0); select pg_temp.mkvl(5039, 5019, -1, 2); select pg_temp.mkdo(5040, 5019, 'swap_day_off', 0);
select pg_temp.mkg(5020); select pg_temp.mkdo(5041, 5020, 'swap_day_off', 0); select pg_temp.mkvl(5042, 5020, -1, 2); select pg_temp.mkdo(5043, 5020, 'swap_day_off', 0);
-- U12 (BUG, R-2). Failure caught: T, C (Monday-Tuesday), V (Monday only) applied in that order, undo T on Tuesday: V ended yesterday and is not a holder, so the guard goes to C's consecutive day-off (never kept on an expired vacation).
select pg_temp.mkg(5021); select pg_temp.mktr(5044, 5021, 1, 2, -1); select pg_temp.mkco(5045, 5021, -1, 0); select pg_temp.mkvl(5046, 5021, -1, -1);
-- U13 (U13a CHANGE by #3291; U13b control). Failure caught: U13a, a vacation undone while a LATER standalone swap entry runs today wrote on_duty over the entry's swap (#3291 now keeps it);
-- U13b: the standalone-swap arm of #3115 stays for an undone SWAP.
select pg_temp.mkg(5022); select pg_temp.mkvl(5047, 5022, -1, 2); select pg_temp.mksx(5022, 'swap_day_off'); update public.employees set status = 'swap_day_off' where id = pg_temp.g(5022);
select pg_temp.mkg(5023); select pg_temp.mkdo(5048, 5023, 'swap_day_off', 0); select pg_temp.mksx(5023, 'swap_day_off'); update public.employees set status = 'swap_day_off' where id = pg_temp.g(5023);
-- U14 (CHANGE, F-2 i). Failure caught: C (covers), then a transfer T, then swap S: undoing S answered consecutive_day_off on main (no order test); the transfer T was applied after C and sets duty, so the guard goes on duty at T's store.
select pg_temp.mkg(5024); select pg_temp.mkco(5049, 5024, -1, 0); select pg_temp.mktr(5050, 5024, 1, 2); select pg_temp.mkdo(5051, 5024, 'swap_day_off', 0);
-- U14b (control, F-2 ii). Failure caught: keying a swap holder on the request start date instead of its movement: swap A (start yesterday) had its movement re-dated to today; undoing the later swap B still leaves A's swap_day_off.
select pg_temp.mkg(5025); select pg_temp.mkdo(5052, 5025, 'swap_day_off', -1); update public.guard_movement_reports set effective_date = pg_temp.d(0) where id = pg_temp.mvof(5052); select pg_temp.mkdo(5053, 5025, 'swap_day_off', 0);
-- U15 (regression, D4) + control (BUG). Failure caught: a vacation V1 still on the calendar but ended early by a Movements-page return to duty: undoing a later swap request wrote on_vacation_leave (v2.1); it goes on duty.
-- Control: without the standalone return the same sequence leaves the vacation.
select pg_temp.mkg(5026); select pg_temp.mkvl(5054, 5026, -2, 2); select pg_temp.mksx(5026, 'request_back_to_duty'); update public.employees set status = 'on_duty' where id = pg_temp.g(5026); select pg_temp.mkdo(5055, 5026, 'swap_day_off', 0);
select pg_temp.mkg(5027); select pg_temp.mkvl(5056, 5027, -2, 2); select pg_temp.mkdo(5057, 5027, 'swap_day_off', 0);
-- U16 (CHANGE, D4) + control (green). Failure caught: C covers, a standalone return to duty is applied after it, swap S undone: main answered consecutive_day_off (the consecutive day-off was ended by the return); the guard goes on duty.
-- Control: a standalone entry applied BEFORE C does not switch C off.
select pg_temp.mkg(5028); select pg_temp.mkco(5058, 5028, -1, 0); select pg_temp.mksx(5028, 'request_back_to_duty'); update public.employees set status = 'on_duty' where id = pg_temp.g(5028); select pg_temp.mkdo(5059, 5028, 'swap_day_off', 0);
select pg_temp.mkg(5029); select pg_temp.mksx(5029, 'request_back_to_duty'); select pg_temp.mkco(5060, 5029, -1, 0); select pg_temp.mkdo(5061, 5029, 'swap_day_off', 0);
-- U16 control 2 (v2.2a; #3115 R3-B1). Failure caught: an ENDED standalone swap (it ended yesterday, so it owns nothing) applied after C switching C off: the guard went on duty
-- instead of back to its still-covering consecutive day-off (the shape of the existing #2795 guard-349 assertion).
select pg_temp.mkg(5090); select pg_temp.mkco(5190, 5090, -1, 0); insert into public.guard_movement_reports (submitted_by, guard_id, detachment_id, movement_type, effective_date, expected_return, notes, review_status, applied_to_status) values ('a8a8a8a8-0000-4000-8000-0000000000a3', pg_temp.g(5090), pg_temp.dt(1), 'swap_day_off', pg_temp.d(-1), pg_temp.d(-1), null, 'acknowledged', true); select pg_temp.mkdo(5191, 5090, 'swap_day_off', 0);

-- U17 (BUG, R1-B1). Failure caught: C, then a standalone swap, then a covering vacation V applied AFTER that swap, then a swap request posted late (dated yesterday, the guard ends on swap_day_off): undoing C kept swap_day_off because the
-- standalone-swap arm only compared the swap with C and never asked whether V was applied after it; V is the latest holder, so the guard stays on vacation.
select pg_temp.mkg(5091); select pg_temp.mkco(5192, 5091, -1, 0); select pg_temp.mksx(5091, 'swap_day_off'); select pg_temp.mkvl(5193, 5091, -1, 2); select pg_temp.mkdo(5194, 5091, 'swap_day_off', -1);
-- U18 (BUG, R2-B1). Failure caught: the U17 sequence with a standalone return to duty applied after the vacation V and before the late swap: the return ends V and the older standalone swap alike, no request still covers the guard,
-- but the standalone-swap arm never asked whether a later live standalone entry switched the swap off (the holders get that check) and answered swap_day_off; the guard goes on duty.
select pg_temp.mkg(5092); select pg_temp.mkco(5195, 5092, -1, 0); select pg_temp.mksx(5092, 'swap_day_off'); select pg_temp.mkvl(5196, 5092, -1, 2); select pg_temp.mksx(5092, 'request_back_to_duty'); select pg_temp.mkdo(5197, 5092, 'swap_day_off', -1);

-- #3291 / #3304 / #3211 (migration 20270129100000_undo_keeps_movement_holders.sql): a later Movements-page entry, or any later recorded status write, is kept by the undo of an older request.
-- Fixtures: guards 5093-5114 and 5116, requests 5198-5223. A Movements-page entry = pg_temp.mkxe (applied, no request behind it, today unless dated); its status is written on the guard by a plain UPDATE (the audit trigger records it, as the page does).
-- "nightly" = the guard was returned to duty by the nightly auto-return (an UPDATE to on_duty) while the swap request stays approved and its movement applied.
create function pg_temp.mkxe(p_gd int, p_type text, p_eff int default 0, p_store int default 1, p_rs text default 'acknowledged', p_ret boolean default false) returns uuid language sql as $f$
  insert into public.guard_movement_reports (submitted_by, guard_id, detachment_id, borrowed_to_detachment_id, movement_type, effective_date, expected_return, notes, review_status, applied_to_status, returned_at)
  values ('a8a8a8a8-0000-4000-8000-0000000000a3', pg_temp.g(p_gd), pg_temp.dt(p_store), case when p_type = 'on_duty_borrowed' then pg_temp.dt(p_store) end, p_type, pg_temp.d(p_eff), pg_temp.d(p_eff), null, p_rs, true, case when p_ret then now() end) returning id $f$;
create function pg_temp.setst(p_gd int, p_status text, p_store int default null) returns void language sql as $f$
  update public.employees set status = p_status, detachment_id = coalesce(case when p_store is not null then pg_temp.dt(p_store) end, detachment_id) where id = pg_temp.g(p_gd) $f$;
-- M0 / M0t (control). Failure caught: the new arms firing on the undone request's own status or store: V* alone (the guard is on V's vacation) goes on duty and V's movement is deleted; T(A->B)* alone goes home to A.
select pg_temp.mkg(5093); select pg_temp.mkvl(5198, 5093, -1, 2);
select pg_temp.mkg(5094); select pg_temp.mktr(5199, 5094, 1, 2);
-- U19 (regression, #3211, green on main). Failure caught: swap A today, a standalone return to duty (an Assignment Order), swap B today: undoing B handed the guard back to A's swap although the return ended it.
select pg_temp.mkg(5095); select pg_temp.mkdo(5200, 5095, 'swap_day_off', 0); select pg_temp.mkxe(5095, 'assignment_order'); select pg_temp.setst(5095, 'on_duty'); select pg_temp.mkdo(5201, 5095, 'swap_day_off', 0);
-- U20 (regression, #3304 request variant, green on main). Failure caught: a completed swap (D-3, returned by the nightly) cancelled while a vacation request covers today: the vacation is a holder, the guard stays on vacation.
select pg_temp.mkg(5096); select pg_temp.mkdo(5202, 5096, 'swap_day_off', -3); select pg_temp.setst(5096, 'on_duty'); select pg_temp.mkvl(5203, 5096, -1, 2);
-- M1 / M2 (BUG, #3304 Movements-page variants). Failure caught: a completed swap cancelled after a LATER Movements-page vacation / sick-leave entry wrote on_duty over that leave.
select pg_temp.mkg(5097); select pg_temp.mkdo(5204, 5097, 'swap_day_off', -3); select pg_temp.setst(5097, 'on_duty'); select pg_temp.mkxe(5097, 'on_vacation_leave'); select pg_temp.setst(5097, 'on_vacation_leave');
select pg_temp.mkg(5098); select pg_temp.mkdo(5205, 5098, 'swap_day_off', -3); select pg_temp.setst(5098, 'on_duty'); select pg_temp.mkxe(5098, 'on_sick_leave'); select pg_temp.setst(5098, 'on_sick_leave');
-- M3 (BUG, discipline / AWOL family). Failure caught: the undo ended a suspension / an unverified AWOL status it never set.
select pg_temp.mkg(5099); select pg_temp.mkvl(5206, 5099, -1, 2); select pg_temp.mkxe(5099, 'suspended'); select pg_temp.setst(5099, 'suspended');
select pg_temp.mkg(5100); select pg_temp.mkvl(5207, 5100, -1, 2); select pg_temp.mkxe(5100, 'awol_unverified'); select pg_temp.setst(5100, 'awol_unverified');
-- M4 (BUG, pool family, a write with no movement). Failure caught: a roster-style status write (floating, no Movements-page entry) was ended by the undo of an older vacation.
select pg_temp.mkg(5101); select pg_temp.mkvl(5208, 5101, -1, 2); select pg_temp.setst(5101, 'floating');
-- M6 (BUG, loan). Failure caught: an unrelated swap undone while the guard is on an unreturned loan to store C: the loan (status borrowed) was ended by writing on_duty.
select pg_temp.mkg(5102); select pg_temp.mkdo(5209, 5102, 'swap_day_off', 0); select pg_temp.mkxe(5102, 'on_duty_borrowed', 0, 3, 'borrowed'); select pg_temp.setst(5102, 'borrowed', 3);
-- M7 (limit, R1-B1 BUG) / M8 (deny) / M9 (BUG) (store family). Failure caught: M9 a later Assignment Order to C: the transfer's undo moved the guard back to the home store A, over the later store; M8 deny: a RETURNED loan holds nothing (the guard is back at B).
-- M7 (#3358, owner decision 2026-12-09; was limit (k) / (m) of 20270129100000): a transfer A->B undone while the guard is on an unreturned loan to C (the loan remembers B as its return store) KEEPS the loan: the guard stays
-- borrowed at C and, in the same transaction, the undo (gm_revert_request_bound, DEFINER) repoints that one open loan's return store B -> A (M7p). Failure caught: the undo drops an active loan (duty at A), or leaves the return store at the
-- cancelled transfer's store B, so the later (manual or nightly) loan return put the guard there. M7r returns the loan after the undo: on duty at A AND the loan row is closed (#3350: a returned_at stamp, not just any RPC status).
-- M7e1 / M7e2 (deny, never guess): two open loans, or a loan whose return store is not the transfer's store, behave as before (duty at home A, nothing repointed).
select pg_temp.mkg(5103); select pg_temp.mktr(5210, 5103, 1, 2); select pg_temp.mkxe(5103, 'on_duty_borrowed', 0, 3, 'borrowed'); select pg_temp.setst(5103, 'borrowed', 3);
update public.guard_movement_reports set prior_status = 'on_duty', prior_detachment_id = pg_temp.dt(2) where guard_id = pg_temp.g(5103) and movement_type = 'on_duty_borrowed';
select pg_temp.mkg(5104); select pg_temp.mktr(5211, 5104, 1, 2); select pg_temp.mkxe(5104, 'on_duty_borrowed', 0, 3, 'borrowed', true);
select pg_temp.mkg(5105); select pg_temp.mktr(5212, 5105, 1, 2); select pg_temp.mkxe(5105, 'assignment_order', 0, 3); select pg_temp.setst(5105, 'on_duty', 3);
select pg_temp.mkg(5951); select pg_temp.mktr(5951, 5951, 1, 2); select pg_temp.mkxe(5951, 'on_duty_borrowed', 0, 3, 'borrowed'); select pg_temp.mkxe(5951, 'on_duty_borrowed', 0, 5, 'borrowed'); select pg_temp.setst(5951, 'borrowed', 3);
update public.guard_movement_reports set prior_status = 'on_duty', prior_detachment_id = pg_temp.dt(2) where guard_id = pg_temp.g(5951) and movement_type = 'on_duty_borrowed';
select pg_temp.mkg(5952); select pg_temp.mktr(5952, 5952, 1, 2); select pg_temp.mkxe(5952, 'on_duty_borrowed', 0, 3, 'borrowed'); select pg_temp.setst(5952, 'borrowed', 3);
update public.guard_movement_reports set prior_status = 'on_duty', prior_detachment_id = pg_temp.dt(5) where guard_id = pg_temp.g(5952) and movement_type = 'on_duty_borrowed';
-- M7L (#216, BUG). Failure caught: the transfer undo repointed the kept loan's return store B -> A but left the licence ledger's live row of that loan (owner-only licence_applied_ops) naming B, so with an expired licence in enforce
-- the loan's return to home A was refused licence_unprovable (the ledger's prior store is what licence_grant_reversal_core compares). 5957 = the undone transfer + loan with its ledger row; 5958 = a second guard of the same shape
-- whose transfer is NOT undone (deny: its ledger row stays at B). 5959 = deny: a transfer that posted nothing (the guard already sat at B, so materialize wrote no ledger row) and a loan from B: the transfer proves nothing about
-- A, so the undo leaves the loan's ledger row at B. #241: it also leaves the loan MOVEMENT's return store at B (key m7lqm; before #241 it moved to A and the return home was refused licence_unprovable), so the return lands at B. The loan's ledger row is written by hand (the fixtures write status with plain UPDATEs, which leave no op note) and
-- linked as the real writer links it: the transfer's row is superseded_by the loan's row.
-- 5960 = deny (R1-S1): a transfer that changed only the guard's STATUS at B (on sick leave at B, on duty after) wrote a ledger row of its own, but with prior store B and applied store B, so it proves nothing about A: the undo
-- succeeds and the loan keeps returning to B (a gate that only checked that the row exists, or only its applied store, would repoint the loan to A).
create function pg_temp.retb(p_gd int) returns text language plpgsql as $f$
declare r jsonb;
begin
  select public.gm_return_borrowed(m.id) into r from public.guard_movement_reports m where m.guard_id = pg_temp.g(p_gd) and m.movement_type = 'on_duty_borrowed';
  return coalesce(r->>'status', '?') || ':' || coalesce(r->>'reason', '') || ':' || pg_temp.gst(p_gd);
exception when others then return 'ERR ' || sqlstate;
end $f$;
select pg_temp.mkg(5957); select pg_temp.mktr(5957, 5957, 1, 2); select pg_temp.mkxe(5957, 'on_duty_borrowed', 0, 3, 'borrowed'); select pg_temp.setst(5957, 'borrowed', 3);
select pg_temp.mkg(5958); select pg_temp.mktr(5958, 5958, 1, 2); select pg_temp.mkxe(5958, 'on_duty_borrowed', 0, 3, 'borrowed'); select pg_temp.setst(5958, 'borrowed', 3);
select pg_temp.mkg(5959, 2); select pg_temp.mktr(5959, 5959, 1, 2); select pg_temp.mkxe(5959, 'on_duty_borrowed', 0, 3, 'borrowed'); select pg_temp.setst(5959, 'borrowed', 3);
select pg_temp.mkg(5960, 2); select pg_temp.setst(5960, 'on_sick_leave'); select pg_temp.mktr(5960, 5960, 1, 2); select pg_temp.mkxe(5960, 'on_duty_borrowed', 0, 3, 'borrowed'); select pg_temp.setst(5960, 'borrowed', 3);
-- #275: 5971 = the guard sat at store 5 (not the request's home store 1; materialize has no drift check) when the transfer 1 -> 2 applied, so the transfer's ledger row says prior 5, applied 2
select pg_temp.mkg(5971, 5); select pg_temp.mktr(5971, 5971, 1, 2); select pg_temp.mkxe(5971, 'on_duty_borrowed', 0, 3, 'borrowed'); select pg_temp.setst(5971, 'borrowed', 3);
-- #275 R1-S1: 5972 = the guard had NO store when the transfer 1 -> 2 applied, so the transfer's ledger row says prior none, applied 2 (a real placement into the store)
select pg_temp.mkg(5972); update public.employees set detachment_id = null where id = pg_temp.g(5972); select pg_temp.mktr(5972, 5972, 1, 2); select pg_temp.mkxe(5972, 'on_duty_borrowed', 0, 3, 'borrowed'); select pg_temp.setst(5972, 'borrowed', 3);
update public.guard_movement_reports set prior_status = 'on_duty', prior_detachment_id = pg_temp.dt(2) where guard_id in (pg_temp.g(5957), pg_temp.g(5958), pg_temp.g(5959), pg_temp.g(5960), pg_temp.g(5971), pg_temp.g(5972)) and movement_type = 'on_duty_borrowed';
update public.licence_applied_ops set superseded_at = now() where employee_id in (pg_temp.g(5957), pg_temp.g(5958), pg_temp.g(5959), pg_temp.g(5960), pg_temp.g(5971), pg_temp.g(5972)) and superseded_at is null;
-- the unnoted setst above moved the transfer's row on to C; the real writer leaves it as the transfer posted it (home -> B) when the loan supersedes it
update public.licence_applied_ops set applied_status = 'on_duty', applied_detachment_id = pg_temp.dt(2) where employee_id in (pg_temp.g(5957), pg_temp.g(5958), pg_temp.g(5960), pg_temp.g(5971), pg_temp.g(5972)) and request_id is not null;
insert into public.licence_applied_ops (employee_id, movement_id, prior_status, prior_detachment_id, applied_status, applied_detachment_id, applied_txid)
  select m.guard_id, m.id, 'on_duty', pg_temp.dt(2), 'borrowed', pg_temp.dt(3), txid_current() - 1 from public.guard_movement_reports m where m.guard_id in (pg_temp.g(5957), pg_temp.g(5958), pg_temp.g(5959), pg_temp.g(5960), pg_temp.g(5971), pg_temp.g(5972)) and m.movement_type = 'on_duty_borrowed';
update public.licence_applied_ops t set superseded_by = l.id from public.licence_applied_ops l
 where t.employee_id = l.employee_id and l.superseded_at is null and t.superseded_at is not null and t.superseded_by is null and t.employee_id in (pg_temp.g(5957), pg_temp.g(5958), pg_temp.g(5959), pg_temp.g(5960), pg_temp.g(5971), pg_temp.g(5972));
select pg_temp.expire(5957); select pg_temp.expire(5959); select pg_temp.expire(5960); select pg_temp.expire(5971); select pg_temp.expire(5972);
-- M7P (#229, BUG). Failure caught: the undo of a transfer A->B while the guard is on a kept loan B->C repointed the loan's ledger row to A but left the guard's EARLIER row P (transfer X->A, superseded by the cancelled transfer's row T)
-- naming T, so the loan's return to A (posting guard rule 2) re-activated nothing and a later undo of X->A with an expired licence in enforce was refused licence_unprovable. 5961 = the sequence in full (stores X1, A2, B5, C3: every transfer goes to an open store; the loan to the closed D3, as in M7L);
-- 5963 = deny: the same shape whose A->B transfer is NOT undone (its chain stays P by T, T by L); 5964 = deny: P ends in a store that is not the home store A (as an unnoted store change in between leaves it): nothing is relinked.
-- The two transfers write their ledger rows through the real materialize path (a noted change inserts a new row and links the old one); the loan's row is written by hand like M7L (the fixtures write status with plain UPDATEs,
-- which leave no op note and, in this one transaction, rewrite the live row in place), linked as the real writer links it: T is superseded_by the loan's row.
create function pg_temp.mkchain(p_gd int, p_rq1 int, p_rq2 int, p_x int, p_a int, p_b int, p_c int) returns void language plpgsql as $f$
begin
  perform pg_temp.mkg(p_gd, p_x); perform pg_temp.mktr(p_rq1, p_gd, p_x, p_a); perform pg_temp.mktr(p_rq2, p_gd, p_a, p_b);
  perform pg_temp.mkxe(p_gd, 'on_duty_borrowed', 0, p_c, 'borrowed'); perform pg_temp.setst(p_gd, 'borrowed', p_c);
  update public.guard_movement_reports set prior_status = 'on_duty', prior_detachment_id = pg_temp.dt(p_b) where guard_id = pg_temp.g(p_gd) and movement_type = 'on_duty_borrowed';
  -- the unnoted setst above moved T on to C; the real writer leaves it as the transfer posted it (A -> B) when the loan supersedes it
  update public.licence_applied_ops set applied_status = 'on_duty', applied_detachment_id = pg_temp.dt(p_b), superseded_at = now() where employee_id = pg_temp.g(p_gd) and superseded_at is null;
  insert into public.licence_applied_ops (employee_id, movement_id, prior_status, prior_detachment_id, applied_status, applied_detachment_id, applied_txid)
    select m.guard_id, m.id, 'on_duty', pg_temp.dt(p_b), 'borrowed', pg_temp.dt(p_c), txid_current() - 1 from public.guard_movement_reports m where m.guard_id = pg_temp.g(p_gd) and m.movement_type = 'on_duty_borrowed';
  update public.licence_applied_ops t set superseded_by = l.id from public.licence_applied_ops l
   where t.employee_id = pg_temp.g(p_gd) and t.request_id = pg_temp.q(p_rq2) and l.employee_id = t.employee_id and l.superseded_at is null;
end $f$;
-- the guard's three rows: P (transfer X->A), T (transfer A->B), L (the loan): live, or by which row each was superseded ('-' = none)
create function pg_temp.lchain(p_gd int, p_rq1 int, p_rq2 int) returns text language sql as $f$
  with p as (select * from public.licence_applied_ops where employee_id = pg_temp.g(p_gd) and request_id = pg_temp.q(p_rq1)),
       t as (select * from public.licence_applied_ops where employee_id = pg_temp.g(p_gd) and request_id = pg_temp.q(p_rq2)),
       l as (select o.* from public.licence_applied_ops o join public.guard_movement_reports m on m.id = o.movement_id where o.employee_id = pg_temp.g(p_gd) and m.movement_type = 'on_duty_borrowed')
  select 'P' || (case when p.superseded_at is null then 'live' else 'by' || coalesce(case p.superseded_by when t.id then 'T' when l.id then 'L' end, '-') end)
      || ' T' || (case when t.superseded_at is null then 'live' else 'by' || coalesce(case t.superseded_by when p.id then 'P' when l.id then 'L' end, '-') end)
      || ' L' || (case when l.superseded_at is null then 'live' else 'spent' end)
    from p, t, l $f$;
select pg_temp.mkchain(5961, 5961, 5962, 1, 2, 5, 3); select pg_temp.mkchain(5963, 5963, 5964, 1, 2, 5, 3); select pg_temp.mkchain(5964, 5965, 5966, 1, 2, 5, 3);
update public.licence_applied_ops set applied_detachment_id = pg_temp.dt(1) where employee_id = pg_temp.g(5964) and request_id = pg_temp.q(5965);
-- 5965 = deny: P's own operation was undone since (its request back to pending, its movement deleted, the link cleared, as gm_revert_request_bound leaves it) but P's superseded ledger row stays. The honest closest state: the
-- real path (undo X->A, re-approve as a no-op re-materialization) cannot be built while the guard sits on the loan, so the movement is deleted and the request set pending directly. P must not be relinked to the loan's row:
-- the loan's return would re-activate stale proof that licence_grant_reversal_core accepts by request id alone.
select pg_temp.mkchain(5965, 5967, 5968, 1, 2, 5, 3);
delete from public.guard_movement_reports where id = pg_temp.mvof(5967);
update public.guard_requests set status = 'pending', approved_at = null, approved_by = null where id = pg_temp.q(5967);
-- 5973 = deny, request check alone: P's request is still approved but now linked to another movement of the guard (re-approved elsewhere), P's own movement stays applied and not cancelled. The other movement is a returned
-- loan: an Assignment Order there would own the store and the undo would skip the repoint altogether, proving nothing.
select pg_temp.mkchain(5973, 5973, 5974, 1, 2, 5, 3);
update public.guard_requests set materialized_movement_id = pg_temp.mkxe(5973, 'on_duty_borrowed', -5, 2, 'acknowledged', true) where id = pg_temp.q(5973);
-- 5974 = deny, movement check alone: P's request stays approved and linked, its movement was cancelled on its own (a cancel does not unlink the request).
select pg_temp.mkchain(5974, 5975, 5976, 1, 2, 5, 3);
update public.guard_movement_reports set review_status = 'cancelled' where id = pg_temp.mvof(5975);
select pg_temp.expire(5961);
-- M7a (BUG, R1-B1): transfer A->B, a standalone Assignment Order to B (a later placement that owns B), the loan B->C, undo. Failure caught: the undo repointed that loan's return store to the home store A although the later
-- Assignment Order made B the guard's store, so the loan's return put the guard back at A over B (the loan must keep returning to B).
-- M7n (BUG, R1-B5): the loan has no destination and the guard row has no store: two NULLs were read as 'the guard is at the loan's store', so the undo kept a loan it could not match and repointed it. Failure caught: that match; the undo goes home to A as before.
select pg_temp.mkg(5953); select pg_temp.mktr(5953, 5953, 1, 2); select pg_temp.mkxe(5953, 'assignment_order', 0, 2); select pg_temp.mkxe(5953, 'on_duty_borrowed', 0, 3, 'borrowed'); select pg_temp.setst(5953, 'borrowed', 3);
update public.guard_movement_reports set prior_status = 'on_duty', prior_detachment_id = pg_temp.dt(2) where guard_id = pg_temp.g(5953) and movement_type = 'on_duty_borrowed';
select pg_temp.mkg(5954); select pg_temp.mktr(5954, 5954, 1, 2); select pg_temp.mkxe(5954, 'on_duty_borrowed', 0, 3, 'borrowed'); select pg_temp.setst(5954, 'borrowed', 3);
update public.guard_movement_reports set prior_status = 'on_duty', prior_detachment_id = pg_temp.dt(2), borrowed_to_detachment_id = null where guard_id = pg_temp.g(5954) and movement_type = 'on_duty_borrowed';
update public.employees set detachment_id = null where id = pg_temp.g(5954);
-- M7b (BUG, R2-B1): transfer A->B, a sick-leave entry at B whose report is retyped to an Assignment Order WITHOUT a re-apply (gm_edit_movement; the guard never moved), the loan B->C, undo. Failure caught: the repoint's later-placement guard read
-- the CURRENT type, took the retyped entry for an Assignment Order that owns B and skipped the repoint, so the loan's return put the guard at B, the cancelled transfer's store; judged by its type at its apply event (sick leave) the transfer was the only
-- mover of B: the loan is repointed to A and its return lands at A. M7c (deny, the mirror): an Assignment Order applied at B and later retyped away owns B (the store helper keeps the store by its apply type): the loan's return store stays B.
select pg_temp.mkg(5955); select pg_temp.mktr(5955, 5955, 1, 2); select pg_temp.mkxe(5955, 'on_sick_leave', 0, 2);
update public.guard_movement_reports set movement_type = 'assignment_order' where guard_id = pg_temp.g(5955) and movement_type = 'on_sick_leave';
select pg_temp.mkxe(5955, 'on_duty_borrowed', 0, 3, 'borrowed'); select pg_temp.setst(5955, 'borrowed', 3);
update public.guard_movement_reports set prior_status = 'on_duty', prior_detachment_id = pg_temp.dt(2) where guard_id = pg_temp.g(5955) and movement_type = 'on_duty_borrowed';
select pg_temp.mkg(5956); select pg_temp.mktr(5956, 5956, 1, 2); select pg_temp.mkxe(5956, 'assignment_order', 0, 2);
update public.guard_movement_reports set movement_type = 'on_sick_leave' where guard_id = pg_temp.g(5956) and movement_type = 'assignment_order';
select pg_temp.mkxe(5956, 'on_duty_borrowed', 0, 3, 'borrowed'); select pg_temp.setst(5956, 'borrowed', 3);
update public.guard_movement_reports set prior_status = 'on_duty', prior_detachment_id = pg_temp.dt(2) where guard_id = pg_temp.g(5956) and movement_type = 'on_duty_borrowed';
-- #241: the undo repoints the loan only on the transfer's own ledger row (home A -> B). This file is ONE transaction, so the unnoted setst / store writes above count as the transfer "finishing its own write" and move
-- that row on to C (or no store); the real loan is a later, noted transaction that supersedes the row and leaves it as the transfer posted it (as M7L below). Restore that shape for the M7 family, so each deny still
-- holds for its own reason, not for a missing proof.
update public.licence_applied_ops set applied_status = 'on_duty', applied_detachment_id = pg_temp.dt(2), superseded_at = now()
 where request_id is not null and employee_id in (pg_temp.g(5103), pg_temp.g(5951), pg_temp.g(5952), pg_temp.g(5953), pg_temp.g(5954), pg_temp.g(5955), pg_temp.g(5956));
-- M10 / M11 (BUG, store + status). Failure caught: a transfer undone after a later sick-leave entry at B: the guard went on duty at home A over the leave (M10); with a later Assignment Order to C in between the leave stays and so does C (M11).
select pg_temp.mkg(5106); select pg_temp.mktr(5213, 5106, 1, 2); select pg_temp.mkxe(5106, 'on_sick_leave', 0, 2); select pg_temp.setst(5106, 'on_sick_leave');
select pg_temp.mkg(5107); select pg_temp.mktr(5214, 5107, 1, 2); select pg_temp.mkxe(5107, 'assignment_order', 0, 3); select pg_temp.setst(5107, 'on_duty', 3); select pg_temp.mkxe(5107, 'on_sick_leave', 0, 3); select pg_temp.setst(5107, 'on_sick_leave');
-- M12 (deny, latest test). Failure caught: V*, a vacation entry x, a standalone return (an Assignment Order), then a late vacation request R whose window ended leaves the guard on vacation again: x is no longer the latest, nothing holds, the guard goes on duty.
select pg_temp.mkg(5108); select pg_temp.mkvl(5215, 5108, -1, 2); select pg_temp.mkxe(5108, 'on_vacation_leave'); select pg_temp.mkxe(5108, 'assignment_order'); select pg_temp.setst(5108, 'on_duty'); select pg_temp.mkvl(5216, 5108, -5, -3);
-- M13 (deny, in-effect window). Failure caught: a swap entry dated yesterday (the guard still shows the swap) was treated as holding today: an ended standalone day-off owns nothing (v2.2a).
select pg_temp.mkg(5109); select pg_temp.mkvl(5217, 5109, -1, 2); select pg_temp.mkxe(5109, 'swap_day_off', -1); select pg_temp.setst(5109, 'swap_day_off');
-- M14 (deny, evidence). Failure caught: a status with no recorded write (the audit has no row for it: set with the trigger off) was kept: the guard goes on duty as before.
select pg_temp.mkg(5110); select pg_temp.mkvl(5218, 5110, -1, 2);
set local session_replication_role = replica; select pg_temp.setst(5110, 'on_sick_leave'); set local session_replication_role = origin;
-- M15 (deny, the request's own write). Failure caught: V's own movement hand-edited into sick leave, the guard on sick leave: the status is the undone request's own, so the undo goes on duty as before.
select pg_temp.mkg(5111); select pg_temp.mkvl(5219, 5111, -1, 2);
set local session_replication_role = replica; update public.guard_movement_reports set movement_type = 'on_sick_leave' where id = pg_temp.mvof(5219); set local session_replication_role = origin;
select pg_temp.setst(5111, 'on_sick_leave');
-- M18 (BUG, R1-B3). Failure caught: a sick-leave entry at B whose acknowledged report was later retyped to an Assignment Order WITHOUT being re-applied (gm_edit_movement does that; the guard never moved) was read as a store placement: undoing the
-- transfer A->B kept B. The entry is judged by its type when it was applied (sick leave): the transfer was the only mover, so the guard goes home to A, on sick leave.
select pg_temp.mkg(5116); select pg_temp.mktr(5223, 5116, 1, 2); select pg_temp.mkxe(5116, 'on_sick_leave', 0, 2); select pg_temp.setst(5116, 'on_sick_leave');
update public.guard_movement_reports set movement_type = 'assignment_order' where guard_id = pg_temp.g(5116) and movement_type = 'on_sick_leave';
-- M17 (control). A permanently-out status is never kept: the inner restore answers guard_out and writes nothing.
select pg_temp.mkg(5112); select pg_temp.mkvl(5220, 5112, -1, 2); select pg_temp.mkxe(5112, 'resigned'); select pg_temp.setst(5112, 'resigned');

select pg_temp.as_user('a8a8a8a8-0000-4000-8000-0000000000a1'); set local role authenticated;
insert into t_x values ('u1a', pg_temp.out(5001, 5001, 'cancelled')), ('u1b', pg_temp.out(5003, 5002, 'pending')),
  ('u2a', pg_temp.out(5005, 5003, 'cancelled')), ('u2b', pg_temp.out(5007, 5004, 'cancelled')), ('u2c', pg_temp.out(5009, 5005, 'cancelled')), ('u2d', pg_temp.out(5011, 5006, 'cancelled')),
  ('u2e', pg_temp.out(5013, 5007, 'cancelled')), ('u2f', pg_temp.out(5015, 5009, 'cancelled')),
  ('u3', pg_temp.out(5018, 5010, 'cancelled')), ('u4', pg_temp.out(5019, 5011, 'cancelled')), ('u5', pg_temp.out(5021, 5012, 'cancelled')),
  ('u6a', pg_temp.out(5025, 5013, 'cancelled')), ('u6b', pg_temp.out(5026, 5014, 'cancelled')), ('u7', pg_temp.out(5031, 5015, 'cancelled')),
  ('u8', pg_temp.out(5033, 5016, 'cancelled')), ('u9', pg_temp.out(5034, 5017, 'cancelled')), ('u10', pg_temp.out(5037, 5018, 'cancelled')),
  ('u11a', pg_temp.out(5040, 5019, 'cancelled')), ('u11b', pg_temp.out(5043, 5020, 'pending')), ('u12', pg_temp.out(5044, 5021, 'cancelled')),
  ('u13a', pg_temp.out(5047, 5022, 'cancelled')), ('u13b', pg_temp.out(5048, 5023, 'cancelled')), ('u14', pg_temp.out(5051, 5024, 'cancelled')), ('u14b', pg_temp.out(5053, 5025, 'cancelled')),
  ('u15', pg_temp.out(5055, 5026, 'cancelled')), ('u15c', pg_temp.out(5057, 5027, 'cancelled')), ('u16', pg_temp.out(5059, 5028, 'cancelled')), ('u16c', pg_temp.out(5061, 5029, 'cancelled')), ('u16d', pg_temp.out(5191, 5090, 'cancelled')), ('u17', pg_temp.out(5192, 5091, 'cancelled')), ('u18', pg_temp.out(5195, 5092, 'cancelled'));
reset role;
-- #3291: the store helper as the app probe reads it (the editor), asked BEFORE the undos below delete the transfers' movements
select pg_temp.as_user('a8a8a8a8-0000-4000-8000-0000000000a1'); set local role authenticated;
insert into t_x values ('sk7', public.gm_transfer_undo_keeps_store(pg_temp.g(5103), pg_temp.q(5210))::text), ('sk8', public.gm_transfer_undo_keeps_store(pg_temp.g(5104), pg_temp.q(5211))::text),
  ('sk9', public.gm_transfer_undo_keeps_store(pg_temp.g(5105), pg_temp.q(5212))::text), ('sk0', public.gm_transfer_undo_keeps_store(pg_temp.g(5094), pg_temp.q(5199))::text);
insert into t_x values ('m0', pg_temp.out(5198, 5093, 'cancelled')), ('m0t', pg_temp.out(5199, 5094, 'cancelled')), ('u19', pg_temp.out(5201, 5095, 'cancelled')), ('u20', pg_temp.out(5202, 5096, 'cancelled')),
  ('m1', pg_temp.out(5204, 5097, 'cancelled')), ('m2', pg_temp.out(5205, 5098, 'cancelled')), ('m3a', pg_temp.out(5206, 5099, 'cancelled')), ('m3b', pg_temp.out(5207, 5100, 'cancelled')), ('m4', pg_temp.out(5208, 5101, 'cancelled')),
  ('m6', pg_temp.out(5209, 5102, 'cancelled')), ('m7', pg_temp.out(5210, 5103, 'cancelled')), ('m7e1', pg_temp.out(5951, 5951, 'cancelled')), ('m7e2', pg_temp.out(5952, 5952, 'cancelled')), ('m7a', pg_temp.out(5953, 5953, 'cancelled')), ('m7n', pg_temp.out(5954, 5954, 'cancelled')), ('m7b', pg_temp.out(5955, 5955, 'cancelled')), ('m7c', pg_temp.out(5956, 5956, 'cancelled')), ('m8', pg_temp.out(5211, 5104, 'cancelled')), ('m9', pg_temp.out(5212, 5105, 'cancelled')),
  ('m10', pg_temp.out(5213, 5106, 'cancelled')), ('m11', pg_temp.out(5214, 5107, 'cancelled')), ('m12', pg_temp.out(5215, 5108, 'cancelled')), ('m13', pg_temp.out(5217, 5109, 'cancelled')),
  ('m14', pg_temp.out(5218, 5110, 'cancelled')), ('m15', pg_temp.out(5219, 5111, 'cancelled')), ('m17', pg_temp.out(5220, 5112, 'cancelled')), ('m18', pg_temp.out(5223, 5116, 'cancelled'));
reset role;
-- the loans' return stores after the undos (M7p: the one open loan now returns to home A = store 1; M7e1: both untouched, store 2; M7e2: untouched, store 5)
insert into t_x values ('m7p', (select string_agg(right(m.prior_detachment_id::text, 1), ',' order by m.id) from public.guard_movement_reports m where m.guard_id = pg_temp.g(5103) and m.movement_type = 'on_duty_borrowed')),
  ('m7e1p', (select string_agg(right(m.prior_detachment_id::text, 1), ',' order by right(m.borrowed_to_detachment_id::text, 1)) from public.guard_movement_reports m where m.guard_id = pg_temp.g(5951) and m.movement_type = 'on_duty_borrowed')),
  ('m7e2p', (select string_agg(right(m.prior_detachment_id::text, 1), ',' order by m.id) from public.guard_movement_reports m where m.guard_id = pg_temp.g(5952) and m.movement_type = 'on_duty_borrowed')),
  ('m7ap', (select string_agg(right(m.prior_detachment_id::text, 1), ',' order by m.id) from public.guard_movement_reports m where m.guard_id = pg_temp.g(5953) and m.movement_type = 'on_duty_borrowed')),
  ('m7bp', (select string_agg(right(m.prior_detachment_id::text, 1), ',' order by m.id) from public.guard_movement_reports m where m.guard_id = pg_temp.g(5955) and m.movement_type = 'on_duty_borrowed')),
  ('m7cp', (select string_agg(right(m.prior_detachment_id::text, 1), ',' order by m.id) from public.guard_movement_reports m where m.guard_id = pg_temp.g(5956) and m.movement_type = 'on_duty_borrowed')),
  ('m7np', (select string_agg(right(m.prior_detachment_id::text, 1), ',' order by m.id) from public.guard_movement_reports m where m.guard_id = pg_temp.g(5954) and m.movement_type = 'on_duty_borrowed'));
-- M7r: the loan is returned (the manual return; the nightly return writes the same store) after the transfer's undo
select pg_temp.as_user('a8a8a8a8-0000-4000-8000-0000000000a1'); set local role authenticated;
insert into t_x values ('m7r', (select coalesce(public.gm_return_borrowed(m.id) ->> 'status', '?') from public.guard_movement_reports m where m.guard_id = pg_temp.g(5103) and m.movement_type = 'on_duty_borrowed') || ':' || pg_temp.gst(5103));
insert into t_x values ('m7br', (select coalesce(public.gm_return_borrowed(m.id) ->> 'status', '?') from public.guard_movement_reports m where m.guard_id = pg_temp.g(5955) and m.movement_type = 'on_duty_borrowed') || ':' || pg_temp.gst(5955));
reset role;
-- read in its own statement: the return's write is not visible inside the statement that made it
insert into t_x values ('m7rc', (select (m.returned_at is not null and m.returned_by is not null)::text from public.guard_movement_reports m where m.guard_id = pg_temp.g(5103) and m.movement_type = 'on_duty_borrowed'));
-- M7L: the undo and the return in enforce with the licence expired; the ledger's live prior store is read as the owner
update public.licence_posting_settings set mode = 'enforce' where id;
select pg_temp.as_user('a8a8a8a8-0000-4000-8000-0000000000a1'); set local role authenticated;
insert into t_x values ('m7l', pg_temp.out(5957, 5957, 'cancelled'));
reset role;
insert into t_x values ('m7lp', (select right(l.prior_detachment_id::text, 1) from public.licence_applied_ops l where l.employee_id = pg_temp.g(5957) and l.superseded_at is null)),
  ('m7lo', (select right(l.prior_detachment_id::text, 1) from public.licence_applied_ops l where l.employee_id = pg_temp.g(5958) and l.superseded_at is null));
select pg_temp.as_user('a8a8a8a8-0000-4000-8000-0000000000a1'); set local role authenticated;
insert into t_x values ('m7lr', pg_temp.retb(5957));
insert into t_x values ('m7lq', pg_temp.out(5959, 5959, 'cancelled'));
reset role;
insert into t_x values ('m7lqp', (select right(l.prior_detachment_id::text, 1) from public.licence_applied_ops l where l.employee_id = pg_temp.g(5959) and l.superseded_at is null));
-- #241: the loan MOVEMENT row's own return store of that no-op transfer's guard (read as the owner, in its own statement)
insert into t_x values ('m7lqm', (select right(m.prior_detachment_id::text, 1) from public.guard_movement_reports m where m.guard_id = pg_temp.g(5959) and m.movement_type = 'on_duty_borrowed'));
select pg_temp.as_user('a8a8a8a8-0000-4000-8000-0000000000a1'); set local role authenticated;
insert into t_x values ('m7lqr', pg_temp.retb(5959));
insert into t_x values ('m7ls', pg_temp.out(5960, 5960, 'cancelled'));
reset role;
-- R1-S1: the status-only transfer's own ledger row (prior = applied store = B) and the loan's rows after the undo (read as the owner, in their own statements)
insert into t_x values ('m7lst', (select right(t.prior_detachment_id::text, 1) || right(t.applied_detachment_id::text, 1) from public.licence_applied_ops t where t.employee_id = pg_temp.g(5960) and t.request_id is not null));
insert into t_x values ('m7lsm', (select right(m.prior_detachment_id::text, 1) from public.guard_movement_reports m where m.guard_id = pg_temp.g(5960) and m.movement_type = 'on_duty_borrowed')),
  ('m7lsp', (select right(l.prior_detachment_id::text, 1) from public.licence_applied_ops l where l.employee_id = pg_temp.g(5960) and l.superseded_at is null));
-- #275: the drifted guard's transfer (ledger prior 5, applied 2) undone, then the loan returned in enforce with the licence expired
select pg_temp.as_user('a8a8a8a8-0000-4000-8000-0000000000a1'); set local role authenticated;
insert into t_x values ('m7ld', pg_temp.out(5971, 5971, 'cancelled'));
reset role;
insert into t_x values ('m7ldt', (select right(t.prior_detachment_id::text, 1) || right(t.applied_detachment_id::text, 1) from public.licence_applied_ops t where t.employee_id = pg_temp.g(5971) and t.request_id is not null));
insert into t_x values ('m7ldm', (select right(m.prior_detachment_id::text, 1) from public.guard_movement_reports m where m.guard_id = pg_temp.g(5971) and m.movement_type = 'on_duty_borrowed')),
  ('m7ldp', (select right(l.prior_detachment_id::text, 1) from public.licence_applied_ops l where l.employee_id = pg_temp.g(5971) and l.superseded_at is null));
select pg_temp.as_user('a8a8a8a8-0000-4000-8000-0000000000a1'); set local role authenticated;
insert into t_x values ('m7ldr', pg_temp.retb(5971));
insert into t_x values ('m7ln', pg_temp.out(5972, 5972, 'cancelled'));
reset role;
insert into t_x values ('m7lnt', (select coalesce(right(t.prior_detachment_id::text, 1), '-') || right(t.applied_detachment_id::text, 1) from public.licence_applied_ops t where t.employee_id = pg_temp.g(5972) and t.request_id is not null));
insert into t_x values ('m7lnm', (select right(m.prior_detachment_id::text, 1) from public.guard_movement_reports m where m.guard_id = pg_temp.g(5972) and m.movement_type = 'on_duty_borrowed')),
  ('m7lnp', (select right(l.prior_detachment_id::text, 1) from public.licence_applied_ops l where l.employee_id = pg_temp.g(5972) and l.superseded_at is null));
select pg_temp.as_user('a8a8a8a8-0000-4000-8000-0000000000a1'); set local role authenticated;
insert into t_x values ('m7lnr', pg_temp.retb(5972));
reset role;
-- M7P (#229): undo A->B on the kept loan, read the chain, return the loan to A, read the chain, then undo X->A in enforce with the licence expired; the deny guards in between (as the owner, in their own statements)
select pg_temp.as_user('a8a8a8a8-0000-4000-8000-0000000000a1'); set local role authenticated;
insert into t_x values ('m7pu', pg_temp.out(5962, 5961, 'cancelled'));
reset role;
insert into t_x values ('m7pc1', pg_temp.lchain(5961, 5961, 5962));
select pg_temp.as_user('a8a8a8a8-0000-4000-8000-0000000000a1'); set local role authenticated;
insert into t_x values ('m7pr', pg_temp.retb(5961));
reset role;
insert into t_x values ('m7pc2', pg_temp.lchain(5961, 5961, 5962));
select pg_temp.as_user('a8a8a8a8-0000-4000-8000-0000000000a1'); set local role authenticated;
insert into t_x values ('m7px', pg_temp.out(5961, 5961, 'cancelled'));
insert into t_x values ('m7pdu', pg_temp.out(5966, 5964, 'cancelled'));
reset role;
insert into t_x values ('m7pd', pg_temp.lchain(5963, 5963, 5964)), ('m7pe', pg_temp.lchain(5964, 5965, 5966));
select pg_temp.as_user('a8a8a8a8-0000-4000-8000-0000000000a1'); set local role authenticated;
insert into t_x values ('m7pfu', pg_temp.out(5968, 5965, 'cancelled'));
reset role;
insert into t_x values ('m7pf', pg_temp.lchain(5965, 5967, 5968));
select pg_temp.as_user('a8a8a8a8-0000-4000-8000-0000000000a1'); set local role authenticated;
insert into t_x values ('m7pgu', pg_temp.out(5974, 5973, 'cancelled'));
insert into t_x values ('m7phu', pg_temp.out(5976, 5974, 'cancelled'));
reset role;
insert into t_x values ('m7pg', pg_temp.lchain(5973, 5973, 5974)), ('m7ph', pg_temp.lchain(5974, 5975, 5976));
update public.licence_posting_settings set mode = 'report' where id;
select is((select v from t_x where k = 'u1a') || ':' || (pg_temp.mvof(5001) is null)::text || ':' || (select status from public.guard_requests where id = pg_temp.q(5002)) || ':' || (pg_temp.mvof(5002) is not null)::text,
  'restored:on_vacation_leave@1:cancelled:true:approved:true', '#3116 U1 BUG (cancel): undoing V1 while V2 still covers today keeps the vacation; V1''s movement is deleted, V2 and its movement are untouched');
select is((select v from t_x where k = 'u1b') || ':' || (pg_temp.mvof(5003) is null)::text || ':' || (select status from public.guard_requests where id = pg_temp.q(5004)) || ':' || (pg_temp.mvof(5004) is not null)::text,
  'restored:on_vacation_leave@1:pending:true:approved:true', '#3116 U1 BUG (undo-approval): the same through approved -> pending');
select is((select v from t_x where k = 'u2a') || '|' || (select v from t_x where k = 'u2b') || '|' || (select v from t_x where k = 'u2c') || '|' || (select v from t_x where k = 'u2d') || '|' || (select v from t_x where k = 'u2e'),
  'restored:on_duty@1:cancelled|restored:on_duty@1:cancelled|restored:on_duty@1:cancelled|restored:on_duty@1:cancelled|restored:on_duty@1:cancelled',
  '#3116 U2 deny: the other vacation ended yesterday / was cancelled / was never materialized / has a cancelled movement / belongs to another guard: the guard goes on duty as before');
select is((select v from t_x where k = 'u2f'), 'restored:on_vacation_leave@1:cancelled', '#3116 U2 BUG (ending today): a vacation whose last day is today still holds the guard');
select is((select v from t_x where k = 'u3'), 'restored:on_vacation_leave@1:cancelled', '#3116 U3 BUG: undoing a consecutive day-off while an earlier vacation covers today leaves the vacation');
select is((select v from t_x where k = 'u4'), 'restored:on_vacation_leave@1:cancelled', '#3116 U4 BUG: undoing a swap while a later covering vacation holds the guard leaves the vacation');
select is((select v from t_x where k = 'u5'), 'restored:swap_day_off@1:cancelled', '#3116 U5 BUG: undoing a vacation while the guard is on a newer swap leaves the swap');
select is((select v from t_x where k = 'u6a') || '|' || (select v from t_x where k = 'u6b'), 'restored:consecutive_day_off@1:cancelled|restored:on_vacation_leave@1:cancelled',
  '#3116 U6 BUG: V1 C V2: undoing V2 hands the guard to the consecutive day-off (the latest holder), undoing V1 keeps the vacation');
select is((select v from t_x where k = 'u7'), 'restored:on_duty@2:cancelled', '#3116 U7 regression: V1 T V2, undo V2: the later transfer sets duty, the guard stays on duty at its store');
select is((select v from t_x where k = 'u8'), 'restored:swap_day_off@1:cancelled', '#3116 U8 BUG (#3124): a late-posted consecutive day-off undone while Tuesday''s swap is still approved leaves the swap');
select is((select v from t_x where k = 'u9'), 'restored:on_vacation_leave@1:cancelled', '#3116 U9 BUG: a vacation applied after a consecutive day-off (earlier start date) is kept when the consecutive day-off is undone');
select is((select v from t_x where k = 'u10'), 'restored:on_duty@1:cancelled', '#3116 U10 control: an on-duty guard stays on duty when a vacation is undone');
select is((select v from t_x where k = 'u11a') || '|' || (select v from t_x where k = 'u11b'), 'restored:on_vacation_leave@1:cancelled|restored:on_vacation_leave@1:pending',
  '#3116 U11 BUG (R-1): S1 V S2: undoing S2 (cancel and undo-approval) leaves the vacation, not the older swap');
select is((select v from t_x where k = 'u12'), 'restored:consecutive_day_off@1:cancelled', '#3116 U12 BUG (R-2): T C V with V ended yesterday: undoing T goes to the consecutive day-off at home, never an expired vacation');
select is((select v from t_x where k = 'u13a'), 'restored:swap_day_off@1:cancelled', '#3291 U13a CHANGE (was the #3116 D2 control): a vacation undone while a later standalone swap entry runs today leaves the guard on that swap');
select is((select v from t_x where k = 'u13b'), 'restored:swap_day_off@1:cancelled', '#3116 U13 control: an undone SWAP while a standalone swap applied after it runs today keeps swap_day_off (#3115 unchanged)');
select is((select v from t_x where k = 'u14'), 'restored:on_duty@2:cancelled', '#3116 U14 CHANGE (F-2 i): C then T then swap S: undoing S goes on duty at T''s store (main: consecutive_day_off)');
select is((select v from t_x where k = 'u14b'), 'restored:swap_day_off@1:cancelled', '#3116 U14b control (F-2 ii): a swap whose movement was re-dated to today still holds the status when the later swap is undone');
select is((select v from t_x where k = 'u15'), 'restored:on_duty@1:cancelled', '#3116 U15 regression (D4): a vacation ended early by a standalone return to duty is switched off: the guard goes on duty');
select is((select v from t_x where k = 'u15c'), 'restored:on_vacation_leave@1:cancelled', '#3116 U15 BUG (control of D4): without the standalone return the same sequence leaves the vacation');
select is((select v from t_x where k = 'u16'), 'restored:on_duty@1:cancelled', '#3116 U16 CHANGE (D4): C covers, a standalone return is applied after it, swap S undone: the guard goes on duty (main: consecutive_day_off)');
select is((select v from t_x where k = 'u16c'), 'restored:consecutive_day_off@1:cancelled', '#3116 U16 control: a standalone entry applied BEFORE C does not switch C off');
select is((select v from t_x where k = 'u16d'), 'restored:consecutive_day_off@1:cancelled', '#3116 U16 control (v2.2a): an ended standalone swap applied after C switches nothing off, so the undone swap returns the guard to C (an ended entry must not send it on duty)');

select is((select v from t_x where k = 'u17'), 'restored:on_vacation_leave@1:cancelled', '#3116 U17 BUG (R1-B1): C, a standalone swap, V applied after it, a late swap: undoing C leaves the vacation (the later holder), not the older standalone swap; U13 keeps the swap when no holder follows');
select is((select v from t_x where k = 'u18'), 'restored:on_duty@1:cancelled', '#3116 U18 BUG (R2-B1): C, a standalone swap, V, a standalone return to duty, a late swap: undoing C goes on duty (the return ended the swap and V); U13b keeps the swap when nothing later follows');

-- ---- #3291 / #3304 / #3211: a later Movements-page entry or recorded status write is kept ------------------------------------------------------------------
select is((select v from t_x where k = 'm0') || ':' || (pg_temp.mvof(5198) is null)::text, 'restored:on_duty@1:cancelled:true', '#3291 M0 control: V alone (the guard on its own vacation) goes on duty and V''s movement is deleted');
select is((select v from t_x where k = 'm0t'), 'restored:on_duty@1:cancelled', '#3291 M0t control: T(A->B) alone goes home to A');
select is((select v from t_x where k = 'u19'), 'restored:on_duty@1:cancelled', '#3291 U19 regression (#3211, green on main): swap A, a standalone return, swap B undone: the guard goes on duty, never back to A''s swap');
select is((select v from t_x where k = 'u20'), 'restored:on_vacation_leave@1:cancelled', '#3291 U20 regression (#3304, green on main): a completed swap cancelled while a vacation request covers today leaves the vacation');
select is((select v from t_x where k = 'm1'), 'restored:on_vacation_leave@1:cancelled', '#3291 M1 BUG (#3304): a completed swap cancelled after a later Movements-page vacation entry keeps the vacation');
select is((select v from t_x where k = 'm2'), 'restored:on_sick_leave@1:cancelled', '#3291 M2 BUG (#3304): a completed swap cancelled after a later sick-leave entry keeps the sick leave');
select is((select v from t_x where k = 'm3a'), 'restored:suspended@1:cancelled', '#3291 M3a BUG: an older vacation undone after a suspension entry keeps the suspension');
select is((select v from t_x where k = 'm3b'), 'restored:awol_unverified@1:cancelled', '#3291 M3b BUG: an older vacation undone after an AWOL (unverified) entry keeps that status');
select is((select v from t_x where k = 'm4'), 'restored:floating@1:cancelled', '#3291 M4 BUG: an older vacation undone after a status write with no movement (floating) keeps that status');
select is((select v from t_x where k = 'm6'), 'restored:borrowed@3:cancelled', '#3291 M6 BUG: a swap undone while the guard is on an unreturned loan to store C keeps the loan and C');
select is((select v from t_x where k = 'm7'), 'restored:borrowed@3:cancelled', '#3358 M7 BUG: a transfer A->B undone while the guard is on an unreturned loan to C keeps the loan: the guard stays borrowed at C (the undo no longer drops an active loan)');
select is((select v from t_x where k = 'm7p'), '1', '#3358 M7p BUG: in the same undo the one open loan''s return store is repointed from the cancelled transfer''s store B to the home store A');
select is((select v from t_x where k = 'm7r') || ':' || (select v from t_x where k = 'm7rc'), 'returned:on_duty@1:true', '#3358 M7r / #3350: returning that loan after the undo puts the guard on duty at home A (not at B) AND closes the loan (returned_at stamped; not just any RPC status)');
select is((select v from t_x where k = 'm7e1') || '|' || (select v from t_x where k = 'm7e1p'), 'restored:on_duty@1:cancelled|2,2', '#3358 M7e1 deny: two open loans of the guard are never guessed between: duty at home A as before, neither loan repointed');
select is((select v from t_x where k = 'm7e2') || '|' || (select v from t_x where k = 'm7e2p'), 'restored:on_duty@1:cancelled|5', '#3358 M7e2 deny: a loan whose return store is not the transfer''s store is not this transfer''s: duty at home A as before, the loan untouched');
select is((select v from t_x where k = 'm7a') || '|' || (select v from t_x where k = 'm7ap'), 'restored:borrowed@3:cancelled|2', '#3358 R1-B1 M7a deny: a later Assignment Order to the transfer''s store B owns B: the undo keeps the loan and its return store stays B (not repointed to home A)');
select is((select v from t_x where k = 'm7b') || '|' || (select v from t_x where k = 'm7bp'), 'restored:borrowed@3:cancelled|1', '#3358 R2-B1 M7b BUG: an entry applied as sick leave and retyped to an Assignment Order without a re-apply owns nothing: the undo keeps the loan and repoints its return store to home A (same later-placement test as the store helper)');
select is((select v from t_x where k = 'm7br'), 'returned:on_duty@1', '#3358 R2-B1 M7b: returning that loan lands the guard at home A, not at the cancelled transfer''s store B');
select is((select v from t_x where k = 'm7c') || '|' || (select v from t_x where k = 'm7cp'), 'restored:borrowed@3:cancelled|2', '#3358 R2-B1 M7c deny: an Assignment Order applied at B and retyped away still owns B (its apply type): the undo succeeds (no P0002), keeps the loan and its return store stays B');
select is((select v from t_x where k = 'm7n') || '|' || (select v from t_x where k = 'm7np'), 'restored:on_duty@1:cancelled|2', '#3358 R1-B5 M7n deny: a loan with no destination at a guard with no store is not a match (NULL = NULL): duty at home A as before, the loan untouched');
select is((select v from t_x where k = 'm8'), 'restored:on_duty@1:cancelled', '#3291 M8 deny: a RETURNED loan holds nothing: the transfer undo goes home to A as before');
select is((select v from t_x where k = 'm9'), 'restored:on_duty@3:cancelled', '#3291 M9 BUG: a transfer undone after a later standalone Assignment Order to C keeps C, not home A');
select is((select v from t_x where k = 'm7l') || '|' || (select v from t_x where k = 'm7lp'), 'restored:borrowed@3:cancelled|1', '#216 M7L BUG: the same undo repoints the guard''s live licence ledger row of the kept loan from the cancelled transfer''s store B to the home store A');
select is((select v from t_x where k = 'm7lr'), 'returned::on_duty@1', '#216 M7L BUG: with an expired licence in enforce the loan''s return to home A is provable after the undo (the ledger names A), not refused licence_unprovable');
select is((select v from t_x where k = 'm7lo'), '2', '#216 M7L deny: the ledger row of another guard''s loan (its transfer not undone) is untouched');
select is((select v from t_x where k = 'm7lq') || '|' || (select v from t_x where k = 'm7lqp') || '|' || (select v from t_x where k = 'm7lqr'), 'restored:borrowed@3:cancelled|2|returned::on_duty@2', '#216 / #241 M7L deny: a transfer that posted nothing (no ledger row of its own: the guard already sat at B) proves nothing about A: the loan''s ledger row stays at B, and (#241) so does the loan''s return store, so the expired-licence return lands the guard back at B (provable), not at A');
select is((select v from t_x where k = 'm7ls') || '|' || (select v from t_x where k = 'm7lst') || '|' || (select v from t_x where k = 'm7lsm') || '|' || (select v from t_x where k = 'm7lsp'), 'restored:borrowed@3:cancelled|22|2|2', '#241 M7L deny (status-only transfer, R1-S1): the transfer wrote a ledger row of its own but with prior store = applied store = B (it never moved the guard from A), so the undo succeeds and neither the kept loan''s return store nor its ledger row moves to A');
select is((select v from t_x where k = 'm7lqm'), '2', '#241 M7L deny (no-op transfer): the transfer never moved the guard (it already sat at B, so its own snapshot shows prior store = its store), so the guard never was at A: the undo succeeds and the kept loan still returns to B, not to the request''s home store A');
select is((select v from t_x where k = 'm7ld') || '|' || (select v from t_x where k = 'm7ldt') || '|' || (select v from t_x where k = 'm7ldm') || '|' || (select v from t_x where k = 'm7ldp') || '|' || (select v from t_x where k = 'm7ldr'), 'restored:borrowed@3:cancelled|52|1|2|conflict:licence_unprovable:borrowed@3',
  '#275 M7L BUG (a real move from another store): the guard sat at store 5, not the home store A, when the transfer A->B applied (its ledger row: prior 5, applied B); undone while the guard stays on its loan, the loan''s return STORE moves to home A (not B, the store of the cancelled transfer), but its licence ledger row keeps its home -> store proof and stays at B (the ledger never recorded A), so with an expired licence in enforce the return to A is refused licence_unprovable and needs an override reason, exactly like the same undo without a loan');
select is((select v from t_x where k = 'm7ln') || '|' || (select v from t_x where k = 'm7lnt') || '|' || (select v from t_x where k = 'm7lnm') || '|' || (select v from t_x where k = 'm7lnp') || '|' || (select v from t_x where k = 'm7lnr'), 'restored:borrowed@3:cancelled|-2|1|2|conflict:licence_unprovable:borrowed@3',
  '#275 M7L (R1-S1, a guard with no store before the transfer): the transfer''s ledger row says prior none, applied B, a real placement into B; undone while the guard stays on its loan, the loan''s return store moves to home A (IS DISTINCT FROM: a plain <> on a NULL prior store would leave it at B), the licence ledger row stays at B, and the expired-licence return to A is refused licence_unprovable');
select is((select v from t_x where k = 'm7pu') || '|' || (select v from t_x where k = 'm7pc1'), 'restored:borrowed@3:cancelled|PbyL Tby- Llive', '#229 M7P BUG: the undo of A->B on the kept loan links the guard''s earlier transfer row P (X->A) to the loan''s row, not to the cancelled transfer''s row T (which points at nothing)');
select is((select v from t_x where k = 'm7pr') || '|' || (select v from t_x where k = 'm7pc2'), 'returned::on_duty@2|Plive Tby- Lspent', '#229 M7P BUG: the loan''s return to home A spends the loan''s row and re-activates P (the guard has a live ledger row again)');
select is((select v from t_x where k = 'm7px'), 'restored:on_duty@1:cancelled', '#229 M7P BUG: with an expired licence in enforce the undo of X->A is provable from the re-activated row, not refused licence_unprovable');
select is((select v from t_x where k = 'm7pd'), 'PbyT TbyL Llive', '#229 M7P deny: a guard of the same shape whose A->B transfer is NOT undone keeps its chain (P by T, T by the loan)');
select is((select v from t_x where k = 'm7pdu') || '|' || (select v from t_x where k = 'm7pe'), 'restored:borrowed@3:cancelled|PbyT TbyL Llive', '#229 M7P deny: when P ends in a store that is not the home store nothing is relinked (the undo still succeeds, no raise)');
select is((select v from t_x where k = 'm7pfu') || '|' || (select v from t_x where k = 'm7pf'), 'restored:borrowed@3:cancelled|PbyT TbyL Llive', '#229 M7P deny (R1-B1): when P''s own operation was undone since (its request pending, its movement gone) nothing is relinked: the undo succeeds and P keeps its stale pointer to T, so the loan''s return cannot re-activate stale proof');
select is((select v from t_x where k = 'm7pgu') || '|' || (select v from t_x where k = 'm7pg'), 'restored:borrowed@3:cancelled|PbyT TbyL Llive', '#229 M7P deny (request link alone): P''s request is approved but now linked to a different movement while P''s own movement is still applied: removing the request-link check would relink P to the loan''s row and the loan''s return would re-activate stale proof');
select is((select v from t_x where k = 'm7phu') || '|' || (select v from t_x where k = 'm7ph'), 'restored:borrowed@3:cancelled|PbyT TbyL Llive', '#229 M7P deny (movement alone): P''s request is approved and still linked, but P''s movement was cancelled: removing the movement check would relink P to the loan''s row and the loan''s return would re-activate stale proof');
select is((select v from t_x where k = 'sk7') || '|' || (select v from t_x where k = 'sk8') || '|' || (select v from t_x where k = 'sk9') || '|' || (select v from t_x where k = 'sk0'), 'true|false|true|false',
  '#3291 / #3358 store helper (as the editor the app probe reads it): a later Assignment Order keeps the store, and so does the one unreturned loan of the transfer''s store (its return store is repointed by the undo); a returned loan and no later entry do not');
select is((select v from t_x where k = 'm10'), 'restored:on_sick_leave@1:cancelled', '#3291 M10 BUG: a transfer undone after a later sick-leave entry keeps the sick leave and the guard goes to home A');
select is((select v from t_x where k = 'm11'), 'restored:on_sick_leave@3:cancelled', '#3291 M11 BUG: a transfer undone after a later Assignment Order to C and a sick-leave entry keeps both: sick leave at C');
select is((select v from t_x where k = 'm12'), 'restored:on_duty@1:cancelled', '#3291 M12 deny (latest test): a vacation entry followed by a standalone return is no longer the latest: the guard goes on duty although a late vacation request put it back on vacation');
select is((select v from t_x where k = 'm13'), 'restored:on_duty@1:cancelled', '#3291 M13 deny (in-effect window): a swap entry dated yesterday owns nothing today: duty');
select is((select v from t_x where k = 'm14'), 'restored:on_duty@1:cancelled', '#3291 M14 deny (evidence): a status with no recorded write is not kept: duty as before');
select is((select v from t_x where k = 'm15'), 'restored:on_duty@1:cancelled', '#3291 M15 deny (the request''s own write): a request movement hand-edited into sick leave, the guard on sick leave: duty as before');
select is((select v from t_x where k = 'm18'), 'restored:on_sick_leave@1:cancelled', '#3291 M18 BUG (R1-B3): a sick-leave entry retyped to an Assignment Order without being re-applied is not a store placement: the transfer undo goes home to A, on sick leave');
select is((select v from t_x where k = 'm17'), 'guard_out:resigned@-:cancelled', '#3291 M17 control: a permanently-out status is never kept: the inner restore answers guard_out and writes no status (today''s answer)');

-- ---- STORE ----------------------------------------------------------------------------------------------------------------------------------------------
-- T1* (BUG). Failure caught: A->B then B->C the same day, B->C''s uuid LOWER (an id order would call it older): undoing A->B restored home A over the later move to C. T1b: undoing B->C goes to B.
select pg_temp.mkg(5030); select pg_temp.mktr(5101, 5030, 1, 2); select pg_temp.mktr(5100, 5030, 2, 5);
select pg_temp.mkg(5031); select pg_temp.mktr(5103, 5031, 1, 2); select pg_temp.mktr(5102, 5031, 2, 5);
select pg_temp.mkg(5032); select pg_temp.mktr(5105, 5032, 1, 2); select pg_temp.mktr(5104, 5032, 2, 5);
-- T2 (BUG, catch-up). Failure caught: the earlier-DATED transfer applied last: undoing the other one must keep its store.
select pg_temp.mkg(5033); select pg_temp.mktr(5106, 5033, 1, 2, 0); select pg_temp.mktr(5107, 5033, 2, 5, -1);
-- T3* (BUG). Failure caught: a transfer undone while a later covering vacation holds the guard: on duty at home although the vacation is approved and applied; the guard keeps the vacation and goes home.
select pg_temp.mkg(5034); select pg_temp.mktr(5108, 5034, 1, 2); select pg_temp.mkvl(5109, 5034, -1, 2);
select pg_temp.mkg(5035); select pg_temp.mktr(5110, 5035, 1, 2); select pg_temp.mkvl(5111, 5035, -1, 2);
-- T4 (BUG). Failure caught: a later transfer superseded the placement but the undo still asked whether the HOME store is closed: store_closed instead of keeping the store.
select pg_temp.mkg(5036); select pg_temp.mktr(5112, 5036, 4, 2); select pg_temp.mktr(5113, 5036, 2, 5);
-- T5 (regression). Failure caught: losing the closed-home prompt when no later transfer exists.
select pg_temp.mkg(5037); select pg_temp.mktr(5114, 5037, 4, 2);
-- T6* (BUG flag half, regression no-flag half). Failure caught: covering vacation + terminated home: the unconfirmed undo must refuse and write nothing; the confirmed one keeps the vacation with no store.
select pg_temp.mkg(5038); select pg_temp.mktr(5115, 5038, 4, 2); select pg_temp.mkvl(5116, 5038, -1, 2);
select pg_temp.mkg(5039); select pg_temp.mktr(5117, 5039, 4, 2); select pg_temp.mkvl(5118, 5039, -1, 2);
-- T7* (BUG). Failure caught: T1 -> T2 -> vacation, undo T1: restored on duty at A over both; the guard keeps the vacation at C.
select pg_temp.mkg(5040); select pg_temp.mktr(5119, 5040, 1, 2); select pg_temp.mktr(5120, 5040, 2, 5); select pg_temp.mkvl(5121, 5040, -1, 2);
select pg_temp.mkg(5041); select pg_temp.mktr(5122, 5041, 1, 2); select pg_temp.mktr(5123, 5041, 2, 5); select pg_temp.mkvl(5124, 5041, -1, 2);
-- T8 (deny). Failure caught: an over-broad store rule: the later transfer is pending (a) / cancelled (b) / has a cancelled movement (c) / is another guard''s (d): the undo goes home as before.
select pg_temp.mkg(5042); select pg_temp.mktr(5125, 5042, 1, 2); select pg_temp.mktr(5126, 5042, 2, 5); update public.guard_requests set status = 'pending' where id = pg_temp.q(5126);
select pg_temp.mkg(5043); select pg_temp.mktr(5127, 5043, 1, 2); select pg_temp.mktr(5128, 5043, 2, 5); update public.guard_requests set status = 'cancelled' where id = pg_temp.q(5128);
select pg_temp.mkg(5044); select pg_temp.mktr(5129, 5044, 1, 2); select pg_temp.mktr(5130, 5044, 2, 5); update public.guard_movement_reports set review_status = 'cancelled' where id = pg_temp.mvof(5130);
select pg_temp.mkg(5045); select pg_temp.mkg(5046); select pg_temp.mktr(5131, 5045, 1, 2); select pg_temp.mktr(5132, 5046, 2, 5);
insert into t_x values ('t6a_audit0', (select count(*)::text from public.guard_request_audit where request_id = pg_temp.q(5115))), ('t6b_audit0', (select count(*)::text from public.guard_request_audit where request_id = pg_temp.q(5117)));
select pg_temp.as_user('a8a8a8a8-0000-4000-8000-0000000000a1'); set local role authenticated;
insert into t_x values ('t1a', pg_temp.out(5101, 5030, 'cancelled')), ('t1b', pg_temp.out(5103, 5031, 'pending')), ('t1c', pg_temp.out(5104, 5032, 'cancelled')), ('t2', pg_temp.out(5106, 5033, 'cancelled')),
  ('t3a', pg_temp.out(5108, 5034, 'cancelled')), ('t3b', pg_temp.out(5110, 5035, 'pending')), ('t4', pg_temp.out(5112, 5036, 'cancelled')),
  ('t5a', pg_temp.out(5114, 5037, 'cancelled')), ('t6a', pg_temp.out(5115, 5038, 'cancelled')), ('t6b', pg_temp.out(5117, 5039, 'pending')),
  ('t7a', pg_temp.out(5119, 5040, 'cancelled')), ('t7b', pg_temp.out(5122, 5041, 'pending')),
  ('t8a', pg_temp.out(5125, 5042, 'cancelled')), ('t8b', pg_temp.out(5127, 5043, 'cancelled')), ('t8c', pg_temp.out(5129, 5044, 'cancelled')), ('t8d', pg_temp.out(5131, 5045, 'cancelled'));
insert into t_x values ('t6a_state', (select status || ':' || (materialized_movement_id is not null)::text from public.guard_requests where id = pg_temp.q(5115)) || ':' || pg_temp.gst(5038) || ':' || (select count(*)::text from public.guard_request_audit where request_id = pg_temp.q(5115))),
  ('t6b_state', (select status || ':' || (materialized_movement_id is not null)::text from public.guard_requests where id = pg_temp.q(5117)) || ':' || pg_temp.gst(5039) || ':' || (select count(*)::text from public.guard_request_audit where request_id = pg_temp.q(5117)));
insert into t_x values ('t5r', pg_temp.rvt(5114, 5037, 'cancelled', true)::text), ('t6ar', pg_temp.rvt(5115, 5038, 'cancelled', true)::text), ('t6br', pg_temp.rvt(5117, 5039, 'pending', true)::text);
reset role;
select is((select v from t_x where k = 't1a') || ':' || (pg_temp.mvof(5101) is null)::text, 'restored:on_duty@5:cancelled:true', '#3116 T1 BUG (cancel): A->B then B->C (lower uuid), undo A->B: the guard stays at C and A->B''s movement is deleted');
select is((select v from t_x where k = 't1b'), 'restored:on_duty@5:pending', '#3116 T1 BUG (undo-approval): the same through approved -> pending');
select is((select v from t_x where k = 't1c'), 'restored:on_duty@2:cancelled', '#3116 T1b regression: undoing B->C (the later one) goes back to B');
select is((select v from t_x where k = 't2'), 'restored:on_duty@5:cancelled', '#3116 T2 BUG (catch-up): the earlier-dated transfer applied last keeps its store when the other is undone');
select is((select v from t_x where k = 't3a') || '|' || (select v from t_x where k = 't3b'), 'restored:on_vacation_leave@1:cancelled|restored:on_vacation_leave@1:pending',
  '#3116 T3 BUG: a transfer undone while a later covering vacation holds the guard: the vacation stays and the guard is at home');
select is((select v from t_x where k = 't4'), 'restored:on_duty@5:cancelled', '#3116 T4 BUG: a later transfer applied and the home store terminated: no store_closed question, the store is kept');
select is((select v from t_x where k = 't5a') || '|' || (select (v::jsonb)->>'status' || ':' || ((v::jsonb)->>'store_closed_unassigned') from t_x where k = 't5r') || '|' || pg_temp.gst(5037),
  'conflict/store_closed:on_duty@2:approved|restored:' || pg_temp.dt(4)::text || '|on_duty@-', '#3116 T5 regression: no later transfer, home terminated: store_closed with nothing written; with the confirm the guard goes on duty with no store, naming the closed home');
select is((select v from t_x where k = 't6a_state') || '|' || (select v from t_x where k = 't6b_state'), 'approved:true:on_vacation_leave@2:' || (select v from t_x where k = 't6a_audit0') || '|approved:true:on_vacation_leave@2:' || (select v from t_x where k = 't6b_audit0'),
  '#3116 T6 regression (no confirm, cancel and undo-approval): the closed-home refusal writes nothing: guard, request, movement link and audit unchanged');
select is((select v from t_x where k = 't6a') || '|' || (select v from t_x where k = 't6b'), 'conflict/store_closed:on_vacation_leave@2:approved|conflict/store_closed:on_vacation_leave@2:approved', '#3116 T6 regression: the unconfirmed undo answers store_closed');
select is((select (v::jsonb)->>'status' || ':' || ((v::jsonb)->>'store_closed_unassigned') from t_x where k = 't6ar') || ':' || pg_temp.gst(5038) || '|' || (select (v::jsonb)->>'status' || ':' || ((v::jsonb)->>'store_closed_unassigned') from t_x where k = 't6br') || ':' || pg_temp.gst(5039),
  'restored:' || pg_temp.dt(4)::text || ':on_vacation_leave@-|restored:' || pg_temp.dt(4)::text || ':on_vacation_leave@-', '#3116 T6 BUG (confirmed, both transitions): the guard keeps the vacation, loses the closed home store and the reply names it');
-- #3116 R3-B1/B2. Failure caught: the success reply omitted the status the undo wrote, so the closed-store reassign step read employees.status AFTER the commit and trusted a value a second admin's undo (or a move to reserve) had since changed.
select is((select (v::jsonb)->>'restored_status' from t_x where k = 't6ar') || '|' || (select (v::jsonb)->>'restored_status' from t_x where k = 't6br'), 'on_vacation_leave|on_vacation_leave',
  '#3116 R3 (branch b, confirmed, both transitions): the reply of a transfer undone onto a kept leave carries restored_status = the leave');
select is((select (v::jsonb)->>'restored_status' from t_x where k = 't5r'), 'on_duty', '#3116 R3 (branch d, confirmed): the reply of the inner duty restore carries restored_status = on_duty');
select is((select v from t_x where k = 't7a') || '|' || (select v from t_x where k = 't7b'), 'restored:on_vacation_leave@5:cancelled|restored:on_vacation_leave@5:pending', '#3116 T7 BUG: T1 T2 vacation, undo T1: the vacation at C, not on duty at A');
select is((select v from t_x where k = 't8a') || '|' || (select v from t_x where k = 't8b') || '|' || (select v from t_x where k = 't8c') || '|' || (select v from t_x where k = 't8d'),
  'restored:on_duty@1:cancelled|restored:on_duty@1:cancelled|restored:on_duty@1:cancelled|restored:on_duty@1:cancelled', '#3116 T8 deny: a later transfer that is pending / cancelled / has a cancelled movement / is another guard''s does not keep the store: the undo goes home');

-- ---- LICENCE (expired, enforce) ---------------------------------------------------------------------------------------------------------------------------
-- L1 (BUG). Failure caught: T1 shape on duty at C with an expired licence: the undo asked to POST the guard back to A and was refused licence_unprovable; keeping C is no posting, nothing to prove, no grant.
-- L2 (BUG). Failure caught: the U1 shape (V1, V2 cover) with an expired licence: the undo was read as a return to duty and refused / wrote on_duty; the vacation stays, no grant.
-- L3a (control). Failure caught: losing the proven exact inverse: a transfer with its own live ledger row, no later transfer, an expired licence: the undo still restores home.
-- L3b (control). Failure caught: the unprovable return to duty at home slipping through in enforce: nothing written, licence_unprovable.
select pg_temp.mkg(5047); select pg_temp.mktr(5133, 5047, 1, 2); select pg_temp.mktr(5134, 5047, 2, 5); select pg_temp.expire(5047);
select pg_temp.mkg(5048); select pg_temp.mkvl(5135, 5048, -1, 2); select pg_temp.mkvl(5136, 5048, 0, 3); select pg_temp.expire(5048);
select pg_temp.mkg(5049); select pg_temp.mktr(5137, 5049, 1, 2); select pg_temp.expire(5049);
select pg_temp.mkg(5050, 2); select pg_temp.mktr(5138, 5050, 1, 2); select pg_temp.expire(5050);   -- the guard already sat at the destination: the posting wrote no ledger row, so the return home has nothing to prove it
-- L5 (BUG, #3291). Failure caught: the M2 shape (a completed swap cancelled after a later sick-leave entry) with an expired licence in enforce: the undo was read as a return to duty and refused licence_unprovable; the guard stays on sick leave, no posting, no grant.
select pg_temp.mkg(5113); select pg_temp.mkdo(5221, 5113, 'swap_day_off', -3); select pg_temp.setst(5113, 'on_duty'); select pg_temp.mkxe(5113, 'on_sick_leave'); select pg_temp.setst(5113, 'on_sick_leave'); select pg_temp.expire(5113);
-- L6 (deny, M16). Failure caught: a duty status (borrowed) written by hand, with no loan entry behind it, kept on a transfer undo: it would skip the licence issuer; the undo takes today's duty path and an unprovable expired-licence return is refused.
select pg_temp.mkg(5114, 2); select pg_temp.mktr(5222, 5114, 1, 2); select pg_temp.setst(5114, 'borrowed'); select pg_temp.expire(5114);
insert into t_x select 'lg' || n, (select count(*)::text from public.licence_posting_grants gr where gr.employee_id = pg_temp.g(n)) from unnest(array[5047, 5048, 5049, 5050, 5113, 5114]) n;
update public.licence_posting_settings set mode = 'enforce' where id;
select pg_temp.as_user('a8a8a8a8-0000-4000-8000-0000000000a1'); set local role authenticated;
insert into t_x values ('l1', pg_temp.out(5133, 5047, 'cancelled')), ('l2', pg_temp.out(5135, 5048, 'cancelled')), ('l3a', pg_temp.out(5137, 5049, 'cancelled')), ('l3b', pg_temp.out(5138, 5050, 'cancelled')), ('l5', pg_temp.out(5221, 5113, 'cancelled')), ('l6', pg_temp.out(5222, 5114, 'cancelled'));
reset role;
update public.licence_posting_settings set mode = 'report' where id;
select is((select v from t_x where k = 'l1') || ':' || ((select count(*)::text from public.licence_posting_grants gr where gr.employee_id = pg_temp.g(5047)) = (select v from t_x where k = 'lg5047'))::text, 'restored:on_duty@5:cancelled:true',
  '#3116 L1 BUG: expired licence, T1 shape on duty at C: restored, no refusal, no grant row');
select is((select v from t_x where k = 'l2') || ':' || ((select count(*)::text from public.licence_posting_grants gr where gr.employee_id = pg_temp.g(5048)) = (select v from t_x where k = 'lg5048'))::text, 'restored:on_vacation_leave@1:cancelled:true',
  '#3116 L2 BUG: expired licence, U1 shape: restored on the vacation, no grant row');
select is((select v from t_x where k = 'l3a'), 'restored:on_duty@1:cancelled', '#3116 L3a control: a proven exact inverse (the transfer''s own ledger row, no later transfer) is restored home in enforce');
select is((select v from t_x where k = 'l3b') || ':' || (pg_temp.mvof(5138) is not null)::text, 'conflict/licence_unprovable:on_duty@2:approved:true', '#3116 L3b control: an unprovable return to duty at home is refused licence_unprovable and nothing is written');
select is((select v from t_x where k = 'l5') || ':' || ((select count(*)::text from public.licence_posting_grants gr where gr.employee_id = pg_temp.g(5113)) = (select v from t_x where k = 'lg5113'))::text, 'restored:on_sick_leave@1:cancelled:true',
  '#3291 L5 BUG: expired licence, M2 shape: restored, the sick leave kept, no refusal, no grant row');
select is((select v from t_x where k = 'l6') || ':' || (pg_temp.mvof(5222) is not null)::text, 'conflict/licence_unprovable:borrowed@2:approved:true', '#3291 L6 deny (M16): a hand-written borrowed status without a loan entry is not kept; the expired-licence return is refused licence_unprovable and nothing is written');

-- ---- WRITER TEXT AND GRANTS -----------------------------------------------------------------------------------------------------------------------------
-- R tripwire. Failure caught: a later edit re-reads the decision, or calls the issuer before the decision, reopening R-3's two-read disagreement (the issuer reads the status helper again).
select ok((select strpos(p.prosrc, 'FOR UPDATE') > 0 and strpos(p.prosrc, 'FOR UPDATE') < strpos(p.prosrc, 'gm_dayoff_restore_target(') from pg_proc p where p.oid = 'public.gm_revert_request_restoring_guard(uuid,text,jsonb,jsonb,uuid,uuid,boolean,boolean,text,uuid)'::regprocedure),
  '#3116 R tripwire: the wrapper locks the guard (FOR UPDATE) before its first helper call');
select ok((select (length(p.prosrc) - length(replace(p.prosrc, 'gm_dayoff_restore_target(', ''))) / length('gm_dayoff_restore_target(') = 1
              and (length(p.prosrc) - length(replace(p.prosrc, 'gm_transfer_undo_keeps_store(', ''))) / length('gm_transfer_undo_keeps_store(') = 1
          from pg_proc p where p.oid = 'public.gm_revert_request_restoring_guard(uuid,text,jsonb,jsonb,uuid,uuid,boolean,boolean,text,uuid)'::regprocedure),
  '#3116 R tripwire: each helper is called exactly once (one decision)');
select ok((select strpos(p.prosrc, 'licence_grant_reversal_request(') > strpos(p.prosrc, 'gm_dayoff_restore_target(') and strpos(p.prosrc, 'gm_transfer_undo_keeps_store(') > 0
              and strpos(p.prosrc, 'licence_grant_reversal_request(') > strpos(p.prosrc, 'gm_transfer_undo_keeps_store(')
          from pg_proc p where p.oid = 'public.gm_revert_request_restoring_guard(uuid,text,jsonb,jsonb,uuid,uuid,boolean,boolean,text,uuid)'::regprocedure),
  '#3116 R tripwire: the issuer call follows both helper calls');
select ok((select strpos(p.prosrc, 'UPDATE public.employees e SET status = v_dst') > 0
              and strpos(p.prosrc, 'UPDATE public.employees e SET status = v_dst') < strpos(p.prosrc, 'UPDATE public.guard_requests r SET %s')
              and strpos(p.prosrc, 'UPDATE public.guard_requests r SET %s') < strpos(p.prosrc, 'DELETE FROM public.guard_movement_reports m WHERE m.id = v_mid')
          from pg_proc p where p.oid = 'public.gm_revert_request_restoring_guard(uuid,text,jsonb,jsonb,uuid,uuid,boolean,boolean,text,uuid)'::regprocedure),
  '#3116 R: the three statements an open sibling PR checks (employee status, request update, movement delete) stay in this order');
select is((select md5(p.prosrc) from pg_proc p where p.oid = 'public.licence_grant_reversal_request(uuid,uuid,uuid,boolean,boolean,text,text)'::regprocedure), '054413a328a85c8851698a75695eb260',
  '#3116 issuer pin: licence_grant_reversal_request is still the 20270117100800 body (a silent issuer change would slip past this change''s no-DEFINER-change premise)');
-- G1. Failure caught: a new helper executable by anon, or not by the signed-in editor / service (the wrapper is INVOKER and calls them as the caller).
select ok(coalesce((select bool_and(has_function_privilege('authenticated', to_regprocedure(f), 'EXECUTE') and has_function_privilege('service_role', to_regprocedure(f), 'EXECUTE'))
                    from unnest(array['public.gm_movement_applied_after(uuid,uuid)', 'public.gm_dayoff_restore_target(uuid,uuid,uuid,boolean)', 'public.gm_transfer_undo_keeps_store(uuid,uuid)']) f where to_regprocedure(f) is not null), false)
          and (select count(*) from unnest(array['public.gm_movement_applied_after(uuid,uuid)', 'public.gm_transfer_undo_keeps_store(uuid,uuid)']) f where to_regprocedure(f) is not null) = 2,
  '#3116 G1 allow: the three helpers exist and authenticated and service_role may execute them');
select ok(coalesce(not exists (select 1 from unnest(array['public.gm_movement_applied_after(uuid,uuid)', 'public.gm_dayoff_restore_target(uuid,uuid,uuid,boolean)', 'public.gm_transfer_undo_keeps_store(uuid,uuid)']) f
                               where to_regprocedure(f) is not null and (has_function_privilege('anon', to_regprocedure(f), 'EXECUTE') or exists (select 1 from pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a where p.oid = to_regprocedure(f) and a.grantee = 0)))
                      and to_regprocedure('public.gm_transfer_undo_keeps_store(uuid,uuid)') is not null, false),
  '#3116 G1 deny: no helper is executable by anon or PUBLIC');
-- G2. Failure caught: a scoped reader getting a wrong "no later transfer" (true) from rows it cannot read, or the editor not seeing the later transfer: the supervisor of D1 cannot read the later transfer (D2 -> D3), the editor can.
select pg_temp.as_user('a8a8a8a8-0000-4000-8000-0000000000a6'); set local role authenticated;
insert into t_x values ('g2sup', pg_temp.try_j(format('select public.gm_transfer_undo_keeps_store(%L, %L)::text', pg_temp.g(5030), pg_temp.q(5101))));
reset role;
select pg_temp.as_user('a8a8a8a8-0000-4000-8000-0000000000a1'); set local role authenticated;
insert into t_x values ('g2ed', pg_temp.try_j(format('select public.gm_transfer_undo_keeps_store(%L, %L)::text', pg_temp.g(5030), pg_temp.q(5101))));
reset role;
select pg_temp.setcl('');
select is((select v from t_x where k = 'g2ed') || '|' || (select v from t_x where k = 'g2sup'), 'true|false', '#3116 G2: the Deployment editor sees the later transfer (true); a supervisor who cannot read it gets false');


-- T30 (#3254, deny + allow). Failure caught: a Deployment editor deleting an approved request whose movement is still in force. The movement then keeps its record row with a matching applied_seq, so
-- gm_dayoff_restore_target never counts it as the guard's swap and cancelling the guard's consecutive day-off sends the guard on duty although the swap still covers today (20270124100000 KNOWN LIMIT (a)).
-- Fixtures: A approved swap (deny); B the same request cancelled first (allow); C older consecutive + newer swap today (deny, then the cancel of the consecutive leaves the swap); D approved request whose linked
-- movement is visible but was never applied (allow: a guard that over-refuses would block it).
create function pg_temp.try_dml_msg(p_sql text) returns text language plpgsql as $f$
declare v_n bigint;
begin execute p_sql; get diagnostics v_n = row_count; return 'ok:' || v_n;
exception when others then return sqlstate || '|' || sqlerrm; end $f$;
select pg_temp.mk(2000, 'on_duty', pg_temp.d(100)); select pg_temp.mkdo(2000, 2000, 'swap_day_off', 0);
select pg_temp.mk(2001, 'on_duty', pg_temp.d(100)); select pg_temp.mkdo(2001, 2001, 'swap_day_off', 0);
select pg_temp.mk(2002, 'on_duty', pg_temp.d(100)); select pg_temp.mkco(2002, 2002, -1, 0); select pg_temp.mkdo(2003, 2002, 'swap_day_off', 0);
select pg_temp.mk(2004, 'on_duty', pg_temp.d(100)); select pg_temp.mkdo(2004, 2004, 'swap_day_off', 0);
set local session_replication_role = replica;
update public.guard_movement_reports set applied_to_status = false where id = pg_temp.mvof(2004);
set local session_replication_role = origin;
select pg_temp.as_user('a8a8a8a8-0000-4000-8000-0000000000a1'); set local role authenticated;
insert into t_x values ('d30a', pg_temp.try_dml_msg(format('delete from public.guard_requests where id = %L', pg_temp.q(2000))));
insert into t_x values ('rv30b', (pg_temp.rv(2001, 2001, 'cancelled'))->>'status');
insert into t_x values ('d30b', pg_temp.try_dml_msg(format('delete from public.guard_requests where id = %L', pg_temp.q(2001))));
insert into t_x values ('d30c', pg_temp.try_dml_msg(format('delete from public.guard_requests where id = %L', pg_temp.q(2003))));
insert into t_x values ('rv30c', (pg_temp.rv(2002, 2002, 'cancelled'))->>'status');
insert into t_x values ('d30d', pg_temp.try_dml_msg(format('delete from public.guard_requests where id = %L', pg_temp.q(2004))));
-- R1-B1: the editor may not clear or replace the link of a still-approved request whose movement is in force (that would skip the delete refusal); fixture A is approved and live, 2004's movement was never applied
insert into t_x values ('l30a', pg_temp.try_dml_msg(format('update public.guard_requests set materialized_movement_id = null where id = %L', pg_temp.q(2000))));
insert into t_x values ('l30b', pg_temp.try_dml_msg(format('update public.guard_requests set materialized_movement_id = %L where id = %L', pg_temp.mvof(2003), pg_temp.q(2000))));
reset role;
-- 2004 is deleted above, so its twin for the allow arm is built here: approved, linked to a movement that was never applied
select pg_temp.mk(2005, 'on_duty', pg_temp.d(100)); select pg_temp.mkdo(2005, 2005, 'swap_day_off', 0);
set local session_replication_role = replica;
update public.guard_movement_reports set applied_to_status = false where id = pg_temp.mvof(2005);
set local session_replication_role = origin;
select pg_temp.as_user('a8a8a8a8-0000-4000-8000-0000000000a1'); set local role authenticated;
insert into t_x values ('l30c', pg_temp.try_dml_msg(format('update public.guard_requests set materialized_movement_id = null where id = %L', pg_temp.q(2005))));
reset role;
-- R2-B2: ONE update that un-approves AND clears the link is refused like the clear alone (2006, approved + live); a status change alone keeps working (2007: the recorded bare un-approve, the link stays)
-- R2-B1: a request-made movement is not revived once no approved request holds it. 2008: cancelled movement, request deleted by the owner (the record stays): the editor's revive is refused.
-- 2009: cancelled movement whose approved request still links it: the revive is allowed. 2010: no record (a standalone movement), request deleted: the revive is allowed.
select pg_temp.mk(2006, 'on_duty', pg_temp.d(100)); select pg_temp.mkdo(2006, 2006, 'swap_day_off', 0);
select pg_temp.mk(2007, 'on_duty', pg_temp.d(100)); select pg_temp.mkdo(2007, 2007, 'swap_day_off', 0);
select pg_temp.mk(2008, 'on_duty', pg_temp.d(100)); select pg_temp.mkdo(2008, 2008, 'swap_day_off', 0);
select pg_temp.mk(2009, 'on_duty', pg_temp.d(100)); select pg_temp.mkdo(2009, 2009, 'swap_day_off', 0);
select pg_temp.mk(2010, 'on_duty', pg_temp.d(100)); select pg_temp.mkdo(2010, 2010, 'swap_day_off', 0);
insert into t_x values ('mv2008', pg_temp.mvof(2008)::text), ('mv2009', pg_temp.mvof(2009)::text), ('mv2010', pg_temp.mvof(2010)::text);
set local session_replication_role = replica;
update public.guard_movement_reports set review_status = 'cancelled' where id in (pg_temp.mvof(2008), pg_temp.mvof(2009), pg_temp.mvof(2010));
set local session_replication_role = origin;
delete from public.guard_requests where id in (pg_temp.q(2008), pg_temp.q(2010));
delete from public.guard_request_materialized_movements where movement_id = (select v::uuid from t_x where k = 'mv2010');
select pg_temp.as_user('a8a8a8a8-0000-4000-8000-0000000000a1'); set local role authenticated;
insert into t_x values ('u30a', pg_temp.try_dml_msg(format('update public.guard_requests set status = %L, materialized_movement_id = null where id = %L', 'pending', pg_temp.q(2006))));
insert into t_x values ('u30b', pg_temp.try_dml_msg(format('update public.guard_requests set status = %L where id = %L', 'pending', pg_temp.q(2007))));
-- #2900 PR 8: a session role cannot revive a movement by a direct write at all (42501 at the privilege, the movement stays cancelled)
insert into t_x values ('v30d', pg_temp.try_dml_msg(format('update public.guard_movement_reports set review_status = %L where id = %L', 'acknowledged', (select v::uuid from t_x where k = 'mv2008'))));
reset role;
-- the revive guard still judges every writer that is neither the owner nor an unclaimed service_role: a service_role write that carries a signed-in user's claims (auth.uid() set) is judged exactly like the editor's
-- write used to be, so the deny and both allow arms below run as that (the DEFINER entry points write as the owner, which the guard passes by design)
set local role service_role;
insert into t_x values ('v30a', pg_temp.try_dml_msg(format('update public.guard_movement_reports set review_status = %L where id = %L', 'acknowledged', (select v::uuid from t_x where k = 'mv2008'))));
insert into t_x values ('v30b', pg_temp.try_dml_msg(format('update public.guard_movement_reports set review_status = %L where id = %L', 'acknowledged', (select v::uuid from t_x where k = 'mv2009'))));
insert into t_x values ('v30c', pg_temp.try_dml_msg(format('update public.guard_movement_reports set review_status = %L where id = %L', 'acknowledged', (select v::uuid from t_x where k = 'mv2010'))));
reset role;
select is((select v from t_x where k = 'd30a'), '42501|guard request: a request whose movement is in force cannot be deleted; use Cancel / Undo approval in the app',
  '#3254 T30 deny: an editor cannot delete an approved request whose applied movement is in force');
select is((select count(*)::int from public.guard_requests r where r.id = pg_temp.q(2000) and r.materialized_movement_id is not null), 1, '#3254 T30 deny: the refused request and its movement link are untouched');
select is((select v from t_x where k = 'rv30b') || ':' || (select v from t_x where k = 'd30b') || ':' || (select count(*)::int from public.guard_requests where id = pg_temp.q(2001)), 'restored:ok:1:0',
  '#3254 T30 allow: once the editor has cancelled it, the request is deletable');
select is(left((select v from t_x where k = 'd30c'), 6), '42501|', '#3254 T30 e2e: the newer swap request is refused too (older consecutive day-off present)');
select is((select v from t_x where k = 'rv30c') || ':' || (select status from public.employees where id = pg_temp.g(2002)) || ':' || (select count(*)::int from public.guard_requests where id = pg_temp.q(2003)), 'restored:swap_day_off:1',
  '#3254 T30 e2e: cancelling the consecutive day-off then leaves the guard on the swap that still covers today (the request was not deleted)');
select is((select v from t_x where k = 'd30d') || ':' || (select count(*)::int from public.guard_requests where id = pg_temp.q(2004)), 'ok:1:0',
  '#3254 T30 allow: an approved request whose linked movement was never applied stays deletable');
select is((select v from t_x where k = 'l30a'), '42501|guard request: the movement link of an approved request whose movement is in force cannot be cleared or replaced; cancel or undo it first',
  '#3254 R1-B1 T30 deny: an editor cannot clear the movement link of an approved request whose movement is in force');
select is((select v from t_x where k = 'l30b'), '42501|guard request: the movement link of an approved request whose movement is in force cannot be cleared or replaced; cancel or undo it first',
  '#3254 R1-B1 T30 deny: an editor cannot replace the movement link either');
select is((select count(*)::int from public.guard_requests r join public.guard_movement_reports m on m.id = r.materialized_movement_id and m.guard_id = pg_temp.g(2000) where r.id = pg_temp.q(2000)), 1, '#3254 R1-B1 T30 deny: the refused request still links its own movement (neither the clear nor the replace landed)');
select is((select v from t_x where k = 'l30c') || ':' || (select count(*)::int from public.guard_requests r where r.id = pg_temp.q(2005) and r.materialized_movement_id is null),
  '42501|materialized_movement_id is set by materializing the request and cleared by cancelling or undoing its approval:0',
  '#3254 R1-B1 T30 (changed by #2900 PR 4 file B, G5): an editor can no longer clear even the link of an approved request whose movement is not in force: the session-role link guard refuses it (it was allowed before)');
-- the system (owner / service role, the FK clear, the materializers) keeps its path: this session is the owner
update public.guard_requests set materialized_movement_id = null where id = pg_temp.q(2000);
select is((select count(*)::int from public.guard_requests r where r.id = pg_temp.q(2000) and r.materialized_movement_id is null), 1, '#3254 R1-B1 T30 allow: the system path may still clear a link (the FK ON DELETE SET NULL, owner-run writers)');
select is((select v from t_x where k = 'u30a'), '42501|guard request: the movement link of an approved request whose movement is in force cannot be cleared or replaced; cancel or undo it first',
  '#3254 R2-B2 T30 deny: one update that un-approves and clears the link of a request whose movement is in force is refused');
select is((select v from t_x where k = 'u30b') || ':' || (select r.status || ':' || (r.materialized_movement_id is not null)::text from public.guard_requests r where r.id = pg_temp.q(2007)), '42501|guard request: an approved request whose movement is in force cannot be moved off approved directly; use Cancel / Undo approval:approved:true',
  '#3254 R2-B2 T30 (changed by #3315): a status change alone (the bare un-approve) of a request whose movement is in force is refused now and keeps the link; the checked undo is the way out');
select is((select v from t_x where k = 'v30d') || ':' || (select review_status from public.guard_movement_reports where id = (select v::uuid from t_x where k = 'mv2008')),
  '42501|permission denied for table guard_movement_reports:cancelled',
  '#3254 R2-B1 T30 (PR 8): a session role has no direct write to revive a movement with: refused at the privilege, it stays cancelled');
select is((select v from t_x where k = 'v30a') || ':' || (select review_status from public.guard_movement_reports where id = (select v::uuid from t_x where k = 'mv2008')),
  '42501|guard movement: a movement made for a request that no approved request holds any more cannot be applied again; file a new movement instead:cancelled',
  '#3254 R2-B1 T30 deny: a write carrying an editor''s claims cannot revive a request-made movement once its request is gone; it stays cancelled');
select is((select v from t_x where k = 'v30b') || ':' || (select review_status from public.guard_movement_reports where id = (select v::uuid from t_x where k = 'mv2009')), 'ok:1:acknowledged',
  '#3254 R2-B1 T30 allow: a movement whose approved request still links it can be revived');
select is((select v from t_x where k = 'v30c') || ':' || (select review_status from public.guard_movement_reports where id = (select v::uuid from t_x where k = 'mv2010')), 'ok:1:acknowledged',
  '#3254 R2-B1 T30 allow: a standalone movement (no request-origin record) can be revived');
select is((select count(*)::int from public.guard_request_materialized_movements where movement_id = (select v::uuid from t_x where k = 'mv2008')), 1,
  '#3254 R2-B1 T30 fixture: the orphaned movement does carry its request-origin record (the deny is about the record, not a missing row)');
-- ======================================================================================================================
-- 16. #3291 round 2 (R2-B1..B5, R2-F1): cancelling a later Movements-page entry (or bulk-undoing it) restores a vacation / day-off snapshot only while something still holds it
-- ======================================================================================================================
-- Failure caught (all): a request undo KEEPS a later sick leave SL, whose prior_status still names the undone vacation / swap; cancelling SL (gm_commit_revert_checked, the single cancel) or bulk-undoing it
-- (bulk_undo_guard_movement_rows) then wrote that leave back although no request or entry holds it. The decision is made in SQL under the guard's row lock; the caller still sends the stored prior_status.
--   S1 BUG (R2-B1/B2): V undone (sick kept), cancel SL -> on duty            S2 allow: V still approved and covering today -> vacation restored      S3 allow: the latest standalone vacation entry -> restored
--   S4 BUG (R2-B3): an OLD vacation entry, then a standalone return, then V' undone: the old entry is no longer the latest -> on duty
--   S5 BUG (R2-B4): a same-day swap undone to pending whose movement an AWOL case keeps (link cleared): it is not a standalone swap -> on duty
--   S6 deny: a patch naming on_duty while the stored prior_status is a HELD vacation is refused 22023 (the database accepts only its own substitution)
--   B1 BUG (R2-F1) / B2 allow: the bulk undo, V undone / V still approved
create function pg_temp.mksl(p_gd int, p_prior text) returns uuid language sql as $f$
  insert into public.guard_movement_reports (submitted_by, guard_id, detachment_id, movement_type, effective_date, expected_return, review_status, applied_to_status, prior_status, prior_detachment_id)
  values ('a8a8a8a8-0000-4000-8000-0000000000a3', pg_temp.g(p_gd), pg_temp.dt(1), 'on_sick_leave', pg_temp.d(0), pg_temp.d(0), 'acknowledged', true, p_prior, pg_temp.dt(1)) returning id $f$;
create function pg_temp.cx(p_mid uuid, p_gd int, p_send text) returns text language plpgsql as $f$
declare r jsonb;
begin
  r := pg_temp.core_cr(jsonb_build_object('id', p_mid, 'from', 'acknowledged', 'update', jsonb_build_object('review_status', 'cancelled'),
    'employee', jsonb_build_object('id', pg_temp.g(p_gd), 'status', p_send, 'expected_status', 'on_sick_leave'), 'linked', null,
    'audit', jsonb_build_object('from_status', 'acknowledged', 'to_status', 'cancelled', 'actor_id', 'a8a8a8a8-0000-4000-8000-0000000000a1', 'actor_role', 'admin', 'reason', 'pgtap')));
  return coalesce(r->>'status', '?') || ':' || pg_temp.gst(p_gd);
exception when others then return 'ERR' || sqlstate || ':' || pg_temp.gst(p_gd); end $f$;
create function pg_temp.bub(p_mid uuid, p_gd int) returns text language plpgsql as $f$
declare r record;
begin
  select * into r from public.bulk_undo_guard_movement_rows(array[p_mid], array[null]::uuid[]);
  return r.o_undone::text || ':' || coalesce(r.o_skip_reason, '') || ':' || pg_temp.gst(p_gd);
exception when others then return 'ERR' || sqlstate || ':' || pg_temp.gst(p_gd); end $f$;
select pg_temp.mkg(5130); select pg_temp.mkvl(5240, 5130, -1, 2); insert into t_x values ('sl5130', pg_temp.mksl(5130, 'on_vacation_leave')::text); select pg_temp.setst(5130, 'on_sick_leave');
select pg_temp.mkg(5131); select pg_temp.mkvl(5241, 5131, -1, 2); insert into t_x values ('sl5131', pg_temp.mksl(5131, 'on_vacation_leave')::text); select pg_temp.setst(5131, 'on_sick_leave');
select pg_temp.mkg(5132); select pg_temp.mkxe(5132, 'on_vacation_leave'); insert into t_x values ('sl5132', pg_temp.mksl(5132, 'on_vacation_leave')::text); select pg_temp.setst(5132, 'on_sick_leave');
select pg_temp.mkg(5133); select pg_temp.mkxe(5133, 'on_vacation_leave'); select pg_temp.mkxe(5133, 'assignment_order'); select pg_temp.mkvl(5242, 5133, -1, 2);
  insert into t_x values ('sl5133', pg_temp.mksl(5133, 'on_vacation_leave')::text); select pg_temp.setst(5133, 'on_sick_leave');
select pg_temp.mkg(5134); select pg_temp.mkdo(5243, 5134, 'swap_day_off', 0); select pg_temp.mkg(5135);
  insert into public.awol_cases (employee_id, closing_movement_id) values (pg_temp.g(5135), pg_temp.mvof(5243));
  insert into t_x values ('sl5134', pg_temp.mksl(5134, 'swap_day_off')::text); select pg_temp.setst(5134, 'on_sick_leave');
select pg_temp.mkg(5136); select pg_temp.mkvl(5244, 5136, -1, 2); insert into t_x values ('sl5136', pg_temp.mksl(5136, 'on_vacation_leave')::text); select pg_temp.setst(5136, 'on_sick_leave');
select pg_temp.mkg(5137); select pg_temp.mkvl(5245, 5137, -1, 2); insert into t_x values ('sl5137', pg_temp.mksl(5137, 'on_vacation_leave')::text); select pg_temp.setst(5137, 'on_sick_leave');
select pg_temp.mkg(5138); select pg_temp.mkvl(5246, 5138, -1, 2); insert into t_x values ('sl5138', pg_temp.mksl(5138, 'on_vacation_leave')::text); select pg_temp.setst(5138, 'on_sick_leave');
select pg_temp.as_user('a8a8a8a8-0000-4000-8000-0000000000a1'); set local role authenticated;
insert into t_x values ('s1', pg_temp.out(5240, 5130, 'cancelled') || '|' || pg_temp.cx((select v::uuid from t_x where k = 'sl5130'), 5130, 'on_vacation_leave')),
  ('s2', pg_temp.cx((select v::uuid from t_x where k = 'sl5131'), 5131, 'on_vacation_leave')),
  ('s3', pg_temp.cx((select v::uuid from t_x where k = 'sl5132'), 5132, 'on_vacation_leave')),
  ('s4', pg_temp.out(5242, 5133, 'cancelled') || '|' || pg_temp.cx((select v::uuid from t_x where k = 'sl5133'), 5133, 'on_vacation_leave')),
  ('s5', pg_temp.out(5243, 5134, 'pending') || '|' || pg_temp.cx((select v::uuid from t_x where k = 'sl5134'), 5134, 'swap_day_off')),
  ('s6', pg_temp.cx((select v::uuid from t_x where k = 'sl5136'), 5136, 'on_duty')),
  ('b1', pg_temp.out(5245, 5137, 'cancelled') || '|' || pg_temp.bub((select v::uuid from t_x where k = 'sl5137'), 5137)),
  ('b2', pg_temp.bub((select v::uuid from t_x where k = 'sl5138'), 5138));
reset role;
select is((select v from t_x where k = 's1'), 'restored:on_sick_leave@1:cancelled|committed:on_duty@1', '#3291 R2-B1/B2 S1 BUG: V undone (the sick leave is kept), then the sick leave is cancelled through the real commit RPC: the guard goes on duty, not back on the undone vacation');
select is((select v from t_x where k = 's2'), 'committed:on_vacation_leave@1', '#3291 S2 allow: V is still approved and covers today: cancelling the sick leave restores the vacation');
select is((select v from t_x where k = 's3'), 'committed:on_vacation_leave@1', '#3291 S3 allow: the latest live standalone vacation entry holds the guard: the vacation is restored');
select is((select v from t_x where k = 's4'), 'restored:on_sick_leave@1:cancelled|committed:on_duty@1', '#3291 R2-B3 S4 BUG: an old vacation entry followed by a standalone return is not the latest: no vacation is restored');
select is((select v from t_x where k = 's5'), 'restored:on_sick_leave@1:pending|committed:on_duty@1', '#3291 R2-B4 S5 BUG: a swap undone to pending whose movement an AWOL case keeps is no standalone swap: no swap is restored');
select is((select v from t_x where k = 's6'), 'ERR22023:on_sick_leave@1', '#3291 S6 deny: a patch naming on_duty over a HELD vacation snapshot is refused (the database accepts only its own substitution)');
select is((select v from t_x where k = 'b1'), 'restored:on_sick_leave@1:cancelled|true::on_duty@1', '#3291 R2-F1 B1 BUG: the bulk undo of the sick leave after V was undone puts the guard on duty, not on the undone vacation');
select is((select v from t_x where k = 'b2'), 'true::on_vacation_leave@1', '#3291 B2 allow: the bulk undo restores the vacation while V still holds it');

-- ======================================================================================================================
-- 17. #3291 round 3 (R3-B1..B5): the vacation / day-off snapshot of a cancelled later entry follows the WINNING holder, the apply-time type of an older entry, a later recorded return to duty, and the status
--     the database really wrote (the linked back-to-duty request, the closed-store reply)
-- ======================================================================================================================
--   T1 BUG (R3-B1, single cancel) / T1b BUG (bulk undo): the snapshot is an ended standalone swap, an approved VACATION request still covers today: the guard goes to the vacation (the holder), not on duty
--   T2 BUG (R3-B2): the older standalone vacation entry was retyped to sick leave with no re-apply (gm_edit_movement): it applied a vacation, so it still holds: the vacation is restored
--   T3 BUG (R3-B3): an old vacation entry, a roster return to duty (a status write with no movement), then a new vacation request undone: the old entry is over: on duty
--   T3c allow (control): the on-duty write is OLDER than the entry: it holds, the vacation is restored
--   T4 BUG (R3-B4): an Assignment Order cancel whose snapshot is a not-held swap writes on duty: the reopened back-to-duty request (no recorded leave type) names on duty too, not the swap
--   T5 BUG (R3-B5): the closed-store refusal for an Assignment Order cancel whose not-held swap snapshot became on duty says restored_status = on_duty
create function pg_temp.cxr(p_mid uuid, p_gd int) returns text language plpgsql as $f$
declare r jsonb;
begin
  r := pg_temp.core_ct(jsonb_build_object('id', p_mid, 'from', 'acknowledged', 'update', jsonb_build_object('review_status', 'cancelled'),
    'employee', jsonb_build_object('id', pg_temp.g(p_gd), 'status', 'swap_day_off', 'detachment_id', pg_temp.dt(4), 'expected_status', 'on_duty'), 'linked', null,
    'audit', jsonb_build_object('from_status', 'acknowledged', 'to_status', 'cancelled', 'actor_id', 'a8a8a8a8-0000-4000-8000-0000000000a1', 'actor_role', 'admin', 'reason', 'pgtap')));
  return coalesce(r->>'status', '?') || coalesce('/' || (r->>'reason'), '') || ':' || coalesce(r->>'restored_status', '-') || ':' || pg_temp.gst(p_gd);
exception when others then return 'ERR' || sqlstate || ':' || pg_temp.gst(p_gd); end $f$;
create function pg_temp.cxao(p_mid uuid, p_lid uuid, p_gd int) returns text language plpgsql as $f$
declare r jsonb;
begin
  r := pg_temp.core_ct(jsonb_build_object('id', p_mid, 'from', 'acknowledged', 'update', jsonb_build_object('review_status', 'cancelled'),
    'employee', jsonb_build_object('id', pg_temp.g(p_gd), 'status', 'swap_day_off', 'detachment_id', pg_temp.dt(1), 'expected_status', 'on_duty'),
    'linked', jsonb_build_object('id', p_lid, 'update', jsonb_build_object('review_status', 'approved_back_to_duty', 'prior_status', 'swap_day_off', 'resulting_movement_id', null),
      'audit', jsonb_build_object('from_status', 'back_to_duty', 'to_status', 'approved_back_to_duty', 'actor_id', 'a8a8a8a8-0000-4000-8000-0000000000a1', 'actor_role', 'admin', 'reason', null)),
    'audit', jsonb_build_object('from_status', 'acknowledged', 'to_status', 'cancelled', 'actor_id', 'a8a8a8a8-0000-4000-8000-0000000000a1', 'actor_role', 'admin', 'reason', 'pgtap')));
  return coalesce(r->>'status', '?') || ':' || pg_temp.gst(p_gd) || ':' || (select m.prior_status from public.guard_movement_reports m where m.id = p_lid);
exception when others then return 'ERR' || sqlstate || ':' || pg_temp.gst(p_gd); end $f$;
-- T1 / T1b: approved vacation V covering today (-1 .. +2), an ENDED standalone swap entry (dated yesterday), the sick leave over them naming the swap as its snapshot
select pg_temp.mkg(5140); select pg_temp.mkvl(5250, 5140, -1, 2); select pg_temp.mkxe(5140, 'swap_day_off', -1); insert into t_x values ('sl5140', pg_temp.mksl(5140, 'swap_day_off')::text); select pg_temp.setst(5140, 'on_sick_leave');
select pg_temp.mkg(5141); select pg_temp.mkvl(5251, 5141, -1, 2); select pg_temp.mkxe(5141, 'swap_day_off', -1); insert into t_x values ('sl5141', pg_temp.mksl(5141, 'swap_day_off')::text); select pg_temp.setst(5141, 'on_sick_leave');
-- T2: the older vacation entry retyped to sick leave afterwards (no re-apply)
select pg_temp.mkg(5142); insert into t_x values ('x5142', pg_temp.mkxe(5142, 'on_vacation_leave')::text); insert into t_x values ('sl5142', pg_temp.mksl(5142, 'on_vacation_leave')::text); select pg_temp.setst(5142, 'on_sick_leave');
update public.guard_movement_reports set movement_type = 'on_sick_leave' where id = (select v::uuid from t_x where k = 'x5142');
-- T3: old vacation entry, a roster return to duty, a NEW vacation request V' then the sick leave over V'; V' undone (the sick leave is kept)
select pg_temp.mkg(5143); insert into t_x values ('x5143', pg_temp.mkxe(5143, 'on_vacation_leave')::text); select pg_temp.setst(5143, 'on_vacation_leave');
update public.guard_movement_audit set changed_at = now() - interval '2 days' where movement_id = (select v::uuid from t_x where k = 'x5143');
select pg_temp.setst(5143, 'on_duty');
update public.employees_status_audit set changed_at = now() - interval '1 day' where employee_id = pg_temp.g(5143) and new_status = 'on_duty';   -- R4-F1: a roster import is its own transaction, no movement audit row shares its time
select pg_temp.mkvl(5252, 5143, -1, 2); insert into t_x values ('sl5143', pg_temp.mksl(5143, 'on_vacation_leave')::text); select pg_temp.setst(5143, 'on_sick_leave');
-- T3c: the same entry, but the on-duty write is OLDER than it
select pg_temp.mkg(5144); select pg_temp.setst(5144, 'on_sick_leave'); select pg_temp.setst(5144, 'on_duty');
update public.employees_status_audit set changed_at = now() - interval '2 days' where employee_id = pg_temp.g(5144);
select pg_temp.mkxe(5144, 'on_vacation_leave'); select pg_temp.setst(5144, 'on_vacation_leave'); insert into t_x values ('sl5144', pg_temp.mksl(5144, 'on_vacation_leave')::text); select pg_temp.setst(5144, 'on_sick_leave');
-- (E3, owner 2026-12-09: these fixtures' swap snapshot gets an ENDED standalone swap entry behind it, so it WAS backed and nothing holds it now; a swap NOTHING EVER backed is restored, see section 19)
-- T4: an acknowledged Assignment Order (store 2) whose snapshot is a swap nothing holds, and the back-to-duty request it closed (no recorded leave type)
select pg_temp.mkg(5145, 2); select pg_temp.mkxe(5145, 'swap_day_off', -5);
with ao as (insert into public.guard_movement_reports (submitted_by, guard_id, detachment_id, movement_type, effective_date, review_status, applied_to_status, prior_status, prior_detachment_id)
  values ('a8a8a8a8-0000-4000-8000-0000000000a3', pg_temp.g(5145), pg_temp.dt(2), 'assignment_order', pg_temp.d(0), 'acknowledged', true, 'swap_day_off', pg_temp.dt(1)) returning id)
  insert into t_x select 'ao5145', id::text from ao;
with rb as (insert into public.guard_movement_reports (submitted_by, guard_id, detachment_id, movement_type, effective_date, review_status, resulting_movement_id, rbtd_leave_type)
  values ('a8a8a8a8-0000-4000-8000-0000000000a3', pg_temp.g(5145), pg_temp.dt(1), 'request_back_to_duty', pg_temp.d(-5), 'back_to_duty', (select v::uuid from t_x where k = 'ao5145'), null) returning id)
  insert into t_x select 'rb5145', id::text from rb;
-- T5: an Assignment Order (store 2) whose snapshot is a swap nothing holds and whose prior store D4 has closed: restoring ON DUTY at D4 is refused, and the refusal names on_duty
select pg_temp.mkg(5146, 2); select pg_temp.mkxe(5146, 'swap_day_off', -5);
with ao as (insert into public.guard_movement_reports (submitted_by, guard_id, detachment_id, movement_type, effective_date, review_status, applied_to_status, prior_status, prior_detachment_id)
  values ('a8a8a8a8-0000-4000-8000-0000000000a3', pg_temp.g(5146), pg_temp.dt(2), 'assignment_order', pg_temp.d(0), 'acknowledged', true, 'swap_day_off', pg_temp.dt(4)) returning id)
  insert into t_x select 'ao5146', id::text from ao;
select pg_temp.as_user('a8a8a8a8-0000-4000-8000-0000000000a1'); set local role authenticated;
insert into t_x values ('r3_t1', pg_temp.cx((select v::uuid from t_x where k = 'sl5140'), 5140, 'swap_day_off')),
  ('r3_t1b', pg_temp.bub((select v::uuid from t_x where k = 'sl5141'), 5141)),
  ('r3_t2', pg_temp.cx((select v::uuid from t_x where k = 'sl5142'), 5142, 'on_vacation_leave')),
  ('r3_t3', pg_temp.out(5252, 5143, 'cancelled') || '|' || pg_temp.cx((select v::uuid from t_x where k = 'sl5143'), 5143, 'on_vacation_leave')),
  ('r3_t3c', pg_temp.cx((select v::uuid from t_x where k = 'sl5144'), 5144, 'on_vacation_leave')),
  ('r3_t4', pg_temp.cxao((select v::uuid from t_x where k = 'ao5145'), (select v::uuid from t_x where k = 'rb5145'), 5145)),
  ('r3_t5', pg_temp.cxr((select v::uuid from t_x where k = 'ao5146'), 5146));
reset role;
select is((select v from t_x where k = 'r3_t1'), 'committed:on_vacation_leave@1', '#3291 R3-B1 T1 BUG: the snapshot is an ended swap and an approved vacation request still covers today: the single cancel restores the VACATION (the winning holder), not on duty');
select is((select v from t_x where k = 'r3_t1b'), 'true::on_vacation_leave@1', '#3291 R3-B1 T1b BUG: the same through the bulk undo');
select is((select v from t_x where k = 'r3_t2'), 'committed:on_vacation_leave@1', '#3291 R3-B2 T2 BUG: an older vacation entry retyped to sick leave with no re-apply still holds the vacation it applied: restored');
select is((select v from t_x where k = 'r3_t3'), 'restored:on_sick_leave@1:cancelled|committed:on_duty@1', '#3291 R3-B3 T3 BUG: an old vacation entry ended by a later roster return to duty (no movement) does not hold: on duty');
select is((select v from t_x where k = 'r3_t3c'), 'committed:on_vacation_leave@1', '#3291 R3-B3 T3c allow: an on-duty write OLDER than the vacation entry does not end it: the vacation is restored');
select is((select v from t_x where k = 'r3_t4'), 'committed:on_duty@1:on_duty', '#3291 R3-B4 T4 BUG: the Assignment Order cancel writes on duty and the reopened back-to-duty request records on duty, not the swap the guard was never restored to');
select is((select v from t_x where k = 'r3_t5'), 'conflict/store_closed:on_duty:on_duty@2', '#3291 R3-B5 T5 BUG: the closed-store refusal names the status the database would write (on_duty), not the pre-swap snapshot');

-- ======================================================================================================================
-- 18. #3291 round 4 (R4-B1..B4, R4-F1): the on-duty evidence of an entry's end is a write NO movement made; a standalone holder of another leave type wins; the retype guard of the request holder reads the applied type;
--     an empty linked leave type is a missing one
-- ======================================================================================================================
-- A movement's status write shares its changed_at (the transaction time) with that movement's guard_movement_audit row, the pairing the stats readers use; a roster import writes the status alone.
--   B1 BUG: cancelling an Assignment Order placed over an open vacation entry counted the order's OWN on-duty write as a return to duty: on duty instead of the vacation
--   F1 BUG: the same order was cancelled earlier (its on-duty write stays in employees_status_audit), then a sick leave over the vacation is cancelled: the dead write ended the vacation
--   B2 BUG: the snapshot is an ended standalone swap, an open standalone VACATION entry holds: the vacation is restored (the standalone twin of R3-B1), not on duty
--   B3 BUG: the request holder (an approved vacation) is not switched off by a standalone swap that ended and was retyped afterwards with no re-apply (it applied a swap): the vacation is restored
--   B4 BUG: the linked back-to-duty request with an EMPTY rbtd_leave_type (the edit RPC can store '') takes the status SQL wrote, as a NULL one does (T4)
--   (the allow-control for the on-duty evidence is R3-B3 T3 above: a roster write, no movement behind it, still ends the entry)
create function pg_temp.cxs(p_mid uuid, p_gd int, p_status text, p_dt int) returns text language plpgsql as $f$
declare r jsonb;
begin
  r := pg_temp.core_ct(jsonb_build_object('id', p_mid, 'from', 'acknowledged', 'update', jsonb_build_object('review_status', 'cancelled'),
    'employee', jsonb_build_object('id', pg_temp.g(p_gd), 'status', p_status, 'detachment_id', pg_temp.dt(p_dt), 'expected_status', 'on_duty'), 'linked', null,
    'audit', jsonb_build_object('from_status', 'acknowledged', 'to_status', 'cancelled', 'actor_id', 'a8a8a8a8-0000-4000-8000-0000000000a1', 'actor_role', 'admin', 'reason', 'pgtap')));
  return coalesce(r->>'status', '?') || coalesce('/' || (r->>'reason'), '') || ':' || pg_temp.gst(p_gd);
exception when others then return 'ERR' || sqlstate || ':' || pg_temp.gst(p_gd); end $f$;
-- an acknowledged standalone Assignment Order to store 2 over a guard whose snapshot is the vacation (prior store 1), the guard put on duty at store 2 by its apply
create function pg_temp.mkao(p_gd int, p_prior text) returns uuid language sql as $f$
  insert into public.guard_movement_reports (submitted_by, guard_id, detachment_id, movement_type, effective_date, review_status, applied_to_status, prior_status, prior_detachment_id)
  values ('a8a8a8a8-0000-4000-8000-0000000000a3', pg_temp.g(p_gd), pg_temp.dt(2), 'assignment_order', pg_temp.d(0), 'acknowledged', true, p_prior, pg_temp.dt(1)) returning id $f$;
-- B1 / F1: an open standalone vacation entry applied two days ago, the guard on it, then the Assignment Order and its on-duty write
select pg_temp.mkg(5150); insert into t_x values ('x5150', pg_temp.mkxe(5150, 'on_vacation_leave')::text);
update public.guard_movement_audit set changed_at = now() - interval '2 days' where movement_id = (select v::uuid from t_x where k = 'x5150');
select pg_temp.setst(5150, 'on_vacation_leave'); insert into t_x values ('ao5150', pg_temp.mkao(5150, 'on_vacation_leave')::text); select pg_temp.setst(5150, 'on_duty', 2);
select pg_temp.mkg(5151); insert into t_x values ('x5151', pg_temp.mkxe(5151, 'on_vacation_leave')::text);
update public.guard_movement_audit set changed_at = now() - interval '2 days' where movement_id = (select v::uuid from t_x where k = 'x5151');
select pg_temp.setst(5151, 'on_vacation_leave'); insert into t_x values ('ao5151', pg_temp.mkao(5151, 'on_vacation_leave')::text); select pg_temp.setst(5151, 'on_duty', 2);
-- B2: an open standalone vacation entry, then an ENDED standalone swap (dated yesterday), then the sick leave over them naming the swap
select pg_temp.mkg(5152); select pg_temp.mkxe(5152, 'on_vacation_leave'); select pg_temp.mkxe(5152, 'swap_day_off', -1); insert into t_x values ('sl5152', pg_temp.mksl(5152, 'swap_day_off')::text); select pg_temp.setst(5152, 'on_sick_leave');
-- B3: the approved vacation request, an ended standalone swap retyped to sick leave afterwards (no re-apply), the sick leave over them naming the swap
select pg_temp.mkg(5153); select pg_temp.mkvl(5253, 5153, -1, 2); insert into t_x values ('x5153', pg_temp.mkxe(5153, 'swap_day_off', -1)::text); insert into t_x values ('sl5153', pg_temp.mksl(5153, 'swap_day_off')::text); select pg_temp.setst(5153, 'on_sick_leave');
update public.guard_movement_reports set movement_type = 'on_sick_leave' where id = (select v::uuid from t_x where k = 'x5153');
-- (#2900 PR 3: the app now reaches the core through gm_revert_movement, which derives the walk-back's prior_status itself and blanks only NULL / ''; B4 and the R6-B1 cases below drive the core's own rule through
-- the owner shim with the walk-back an app-built plan sent. A whitespace-only leave type through gm_revert_movement / gm_review_movement is #3370.)
-- B4: T4's order and back-to-duty request, the request's leave type the EMPTY string
select pg_temp.mkg(5154, 2); select pg_temp.mkxe(5154, 'swap_day_off', -5); insert into t_x values ('ao5154', pg_temp.mkao(5154, 'swap_day_off')::text);
with rb as (insert into public.guard_movement_reports (submitted_by, guard_id, detachment_id, movement_type, effective_date, review_status, resulting_movement_id, rbtd_leave_type)
  values ('a8a8a8a8-0000-4000-8000-0000000000a3', pg_temp.g(5154), pg_temp.dt(1), 'request_back_to_duty', pg_temp.d(-5), 'back_to_duty', (select v::uuid from t_x where k = 'ao5154'), '') returning id)
  insert into t_x select 'rb5154', id::text from rb;
-- R6-B1: the same, the request's leave type a TAB (the edit RPC stores any non-empty string): blank in the app and in SQL alike, so the request records on duty, not the stale swap
select pg_temp.mkg(5155, 2); select pg_temp.mkxe(5155, 'swap_day_off', -5); insert into t_x values ('ao5155', pg_temp.mkao(5155, 'swap_day_off')::text);
with rb as (insert into public.guard_movement_reports (submitted_by, guard_id, detachment_id, movement_type, effective_date, review_status, resulting_movement_id, rbtd_leave_type)
  values ('a8a8a8a8-0000-4000-8000-0000000000a3', pg_temp.g(5155), pg_temp.dt(1), 'request_back_to_duty', pg_temp.d(-5), 'back_to_duty', (select v::uuid from t_x where k = 'ao5155'), E'\t') returning id)
  insert into t_x select 'rb5155', id::text from rb;
-- R6-B1 follow-up: the request's leave type the LETTER v (PostgreSQL E'' has no \v escape, so a \v in the strip set would have stripped this letter)
select pg_temp.mkg(5156, 2); select pg_temp.mkxe(5156, 'swap_day_off', -5); insert into t_x values ('ao5156', pg_temp.mkao(5156, 'swap_day_off')::text);
with rb as (insert into public.guard_movement_reports (submitted_by, guard_id, detachment_id, movement_type, effective_date, review_status, resulting_movement_id, rbtd_leave_type)
  values ('a8a8a8a8-0000-4000-8000-0000000000a3', pg_temp.g(5156), pg_temp.dt(1), 'request_back_to_duty', pg_temp.d(-5), 'back_to_duty', (select v::uuid from t_x where k = 'ao5156'), 'v') returning id)
  insert into t_x select 'rb5156', id::text from rb;
-- R6-B1 follow-up: the request's leave type a VERTICAL TAB only
select pg_temp.mkg(5157, 2); select pg_temp.mkxe(5157, 'swap_day_off', -5); insert into t_x values ('ao5157', pg_temp.mkao(5157, 'swap_day_off')::text);
with rb as (insert into public.guard_movement_reports (submitted_by, guard_id, detachment_id, movement_type, effective_date, review_status, resulting_movement_id, rbtd_leave_type)
  values ('a8a8a8a8-0000-4000-8000-0000000000a3', pg_temp.g(5157), pg_temp.dt(1), 'request_back_to_duty', pg_temp.d(-5), 'back_to_duty', (select v::uuid from t_x where k = 'ao5157'), chr(11)) returning id)
  insert into t_x select 'rb5157', id::text from rb;
select pg_temp.as_user('a8a8a8a8-0000-4000-8000-0000000000a1'); set local role authenticated;
insert into t_x values ('r4_b1', pg_temp.cxs((select v::uuid from t_x where k = 'ao5150'), 5150, 'on_vacation_leave', 1)),
  ('r4_f1a', pg_temp.cxs((select v::uuid from t_x where k = 'ao5151'), 5151, 'on_vacation_leave', 1)),
  ('r4_b2', pg_temp.cx((select v::uuid from t_x where k = 'sl5152'), 5152, 'swap_day_off')),
  ('r4_b3', pg_temp.cx((select v::uuid from t_x where k = 'sl5153'), 5153, 'swap_day_off')),
  ('r4_b4', pg_temp.cxao((select v::uuid from t_x where k = 'ao5154'), (select v::uuid from t_x where k = 'rb5154'), 5154)),
  ('r6_b1', pg_temp.cxao((select v::uuid from t_x where k = 'ao5155'), (select v::uuid from t_x where k = 'rb5155'), 5155)),
  ('r6_b1v', pg_temp.cxao((select v::uuid from t_x where k = 'ao5156'), (select v::uuid from t_x where k = 'rb5156'), 5156)),
  ('r6_b1vt', pg_temp.cxao((select v::uuid from t_x where k = 'ao5157'), (select v::uuid from t_x where k = 'rb5157'), 5157));
reset role;
-- F1, second half: the order is cancelled (its on-duty write stays recorded); a sick leave is then filed over the restored vacation and cancelled
insert into t_x values ('sl5151', pg_temp.mksl(5151, 'on_vacation_leave')::text); select pg_temp.setst(5151, 'on_sick_leave');
select pg_temp.as_user('a8a8a8a8-0000-4000-8000-0000000000a1'); set local role authenticated;
insert into t_x values ('r4_f1', pg_temp.cx((select v::uuid from t_x where k = 'sl5151'), 5151, 'on_vacation_leave'));
reset role;
-- R5-B1 BUG: a standalone vacation entry (3 days ago), a swap request posted over it (2 days ago), the request undone yesterday (E1: the guard goes on duty, ending the vacation; the undo's on-duty write and the
-- DELETE audit row of the request's movement share their time), then an ended standalone swap and a sick leave over it, the sick leave cancelled: the undo's return to duty is not a movement's own write, the vacation stays over
select pg_temp.mkg(5160); insert into t_x values ('x5160', pg_temp.mkxe(5160, 'on_vacation_leave')::text); select pg_temp.setst(5160, 'on_vacation_leave');
update public.guard_movement_audit set changed_at = now() - interval '3 days' where movement_id = (select v::uuid from t_x where k = 'x5160');
update public.employees_status_audit set changed_at = now() - interval '3 days' where employee_id = pg_temp.g(5160);
select pg_temp.mkdo(5260, 5160, 'swap_day_off', 0);
update public.guard_movement_audit set changed_at = now() - interval '2 days' where changed_at = now() and COALESCE(new_row, old_row)->>'guard_id' = pg_temp.g(5160)::text;
update public.employees_status_audit set changed_at = now() - interval '2 days' where employee_id = pg_temp.g(5160) and changed_at = now();
select pg_temp.as_user('a8a8a8a8-0000-4000-8000-0000000000a1'); set local role authenticated;
insert into t_x values ('r5_b1u', pg_temp.out(5260, 5160, 'cancelled'));
reset role;
update public.guard_movement_audit set changed_at = now() - interval '1 day' where changed_at = now() and COALESCE(new_row, old_row)->>'guard_id' = pg_temp.g(5160)::text;
update public.employees_status_audit set changed_at = now() - interval '1 day' where employee_id = pg_temp.g(5160) and changed_at = now();
select pg_temp.mkxe(5160, 'swap_day_off', -1); insert into t_x values ('sl5160', pg_temp.mksl(5160, 'swap_day_off')::text); select pg_temp.setst(5160, 'on_sick_leave');
select pg_temp.as_user('a8a8a8a8-0000-4000-8000-0000000000a1'); set local role authenticated;
insert into t_x values ('r5_b1', pg_temp.cx((select v::uuid from t_x where k = 'sl5160'), 5160, 'swap_day_off'));
reset role;
select is((select v from t_x where k = 'r4_b1'), 'committed:on_vacation_leave@1', '#3291 R4-B1 BUG: cancelling an Assignment Order over an open vacation entry does not count the order''s own on-duty write as a return to duty: the vacation is restored');
select is((select v from t_x where k = 'r4_f1a') || '|' || (select v from t_x where k = 'r4_f1'), 'committed:on_vacation_leave@1|committed:on_vacation_leave@1', '#3291 R4-F1 BUG: an on-duty write of an order cancelled earlier is not a return to duty: the sick leave cancel still restores the open vacation');
select is((select v from t_x where k = 'r4_b2'), 'committed:on_vacation_leave@1', '#3291 R4-B2 BUG: the snapshot is an ended standalone swap and an open standalone vacation entry holds: the vacation is restored, not on duty');
select is((select v from t_x where k = 'r4_b3'), 'committed:on_vacation_leave@1', '#3291 R4-B3 BUG: a standalone swap that ended and was retyped afterwards switches nothing off: the approved vacation request is restored');
select is((select v from t_x where k = 'r4_b4'), 'committed:on_duty@1:on_duty', '#3291 R4-B4 BUG: an empty linked leave type is a missing one: the reopened back-to-duty request records on duty, not the swap');

select is((select v from t_x where k = 'r6_b1'), 'committed:on_duty@1:on_duty', '#3291 R6-B1 BUG: a tab-only linked leave type is a missing one in the app and in SQL alike: the reopened back-to-duty request records on duty, not the swap');

select is((select v from t_x where k = 'r6_b1v'), 'committed:on_duty@1:swap_day_off', '#3291 R6-B1 BUG: the letter v is a real leave type, not blank: the reopened back-to-duty request keeps the status it was sent');
select is((select v from t_x where k = 'r6_b1vt'), 'committed:on_duty@1:on_duty', '#3291 R6-B1 BUG: a vertical-tab-only linked leave type is blank in SQL as in the app: the reopened back-to-duty request records on duty');

select is((select v from t_x where k = 'r5_b1u') || '|' || (select v from t_x where k = 'r5_b1'), 'restored:on_duty@1:cancelled|committed:on_duty@1', '#3291 R5-B1 BUG: a request undo over an open vacation entry returns the guard to duty (E1) and that return is a real one: a later sick leave cancel does not revive the vacation');

-- ======================================================================================================================
-- 19. #3291 E3 (owner 2026-12-09): a leave NOTHING ever backed (a status the roster import wrote) is restored by a revert, not ended; a leave that WAS backed and is over still ends; a recorded return to duty after the
--     reverted movement was applied ends an unbacked one too
-- ======================================================================================================================
--   E3a BUG: a roster vacation (no request, no Movements-page entry), a sick leave filed over it and cancelled (single cancel 5170, bulk undo 5171): gm_leave_still_held found no holder and the guard went on duty
--        over a vacation the roster still shows (Failure caught: an Assignment Order or sick-leave cancel over an imported leave silently ending it)
--   E3b allow/deny: the same, but the roster recorded an on-duty write AFTER the sick leave was applied (no movement behind it): the vacation is over, on duty (5172)
--   E3c control: the vacation WAS backed by a Movements-page entry that was cancelled since: nothing holds it now, on duty as before (5173). Its vacation status write shares its backer's time, as the Movements page writes both in
--        one transaction (R10-B1: the leave period the snapshot captured starts at that write)
--   E3d BUG (R10-B1, 5174): an old standalone swap ended and the guard returned to duty, THEN the roster wrote a vacation (no backer), a sick leave over it, cancelled: the old swap is outside the vacation's period, so the vacation is
--        restored (Failure caught: an old ended day-off anywhere in the guard's history made a cancel end a later roster vacation: on duty)
--   E3e BUG (R10-B2, 5175): a roster vacation, a sick leave over it, and a roster on-duty write made AFTER the sick leave but stamped EARLIER (the roster transaction began before the sick leave's, then waited on the guard row): the
--        return counts, on duty (Failure caught: a return to duty written after the sick leave but stamped before it, the transaction start, was missed and the cancel revived the vacation)
--   E3f BUG (R11-B1, 5176): a standalone swap, a sick leave over it cancelled (arm 2 writes the swap back: a real write), the swap EXPIRES, a second sick leave cancelled: the swap was backed, so it ends: on duty
--        (Failure caught: the earlier cancel's restore write was taken as the start of the leave period, the swap's own apply fell outside it and the expired swap was put back with no end date)
--   E3g BUG (R12-B1, 5177): a standalone swap applied and EXPIRED, then the roster writes on_vacation_leave straight over it (no on-duty write between), a sick leave over the vacation cancelled: the vacation nothing backed is
--        restored (Failure caught: only an on-duty write bounded the leave period, so the expired swap's apply counted as a backer of the roster vacation and the cancel put the guard on duty)
--   E3h BUG (R12-B2, 5178): the same, but the roster transaction that wrote the vacation STARTED before the swap was applied (its audit row is written after the swap's, stamped earlier): compared in the guard's write order the
--        swap is before the vacation, so the vacation is restored (Failure caught: the boundary row's transaction-start time was the lower bound, the expired swap fell inside the window and the cancel put the guard on duty)
--   E3i BUG (R13-B1, 5179): a standalone swap written FIRST by a transaction that began AFTER the sick leave's (its audit rows are stamped later than the sick leave's, written earlier), the swap expires, the sick leave over it cancelled:
--        the swap was backed (it is a backer in the guard's write order), so the guard goes on duty (Failure caught: the upper bound compared the swap's transaction-start stamp with the sick leave's, dropped the swap as a backer, and the cancel put the guard back on an expired swap)
--   E3j BUG (R13-B2, 5180): a roster swap, a same-status standalone swap entry (it writes no status row: the guard is already on a swap) stamped LATER than the roster's vacation write that came after it, the sick leave over the vacation, cancelled
--        after the entry's day: the entry is a swap, the leave is a vacation, so nothing backed the vacation: it is restored (Failure caught: a status-less entry was compared with the vacation write by transaction-start time, counted as a backer of a vacation it never touched, and the cancel put the guard on duty)
select pg_temp.mkg(5170); select pg_temp.setst(5170, 'on_vacation_leave'); insert into t_x values ('sl5170', pg_temp.mksl(5170, 'on_vacation_leave')::text); select pg_temp.setst(5170, 'on_sick_leave');
select pg_temp.mkg(5171); select pg_temp.setst(5171, 'on_vacation_leave'); insert into t_x values ('sl5171', pg_temp.mksl(5171, 'on_vacation_leave')::text); select pg_temp.setst(5171, 'on_sick_leave');
select pg_temp.mkg(5172); select pg_temp.setst(5172, 'on_vacation_leave'); insert into t_x values ('sl5172', pg_temp.mksl(5172, 'on_vacation_leave')::text); select pg_temp.setst(5172, 'on_sick_leave');
update public.guard_movement_audit set changed_at = now() - interval '2 days' where movement_id = (select v::uuid from t_x where k = 'sl5172');
select pg_temp.setst(5172, 'on_duty');
update public.employees_status_audit set changed_at = now() - interval '1 day' where employee_id = pg_temp.g(5172) and new_status = 'on_duty';   -- a roster write is its own transaction: no movement audit row shares its time
select pg_temp.setst(5172, 'on_sick_leave');
select pg_temp.mkg(5173); insert into t_x values ('x5173', pg_temp.mkxe(5173, 'on_vacation_leave')::text); select pg_temp.setst(5173, 'on_vacation_leave');
update public.guard_movement_audit set changed_at = now() - interval '3 days' where movement_id = (select v::uuid from t_x where k = 'x5173');
update public.employees_status_audit set changed_at = now() - interval '3 days' where employee_id = pg_temp.g(5173) and new_status = 'on_vacation_leave';
insert into t_x values ('sl5173', pg_temp.mksl(5173, 'on_vacation_leave')::text); select pg_temp.setst(5173, 'on_sick_leave');
-- R16-B2: the entry is cancelled AFTER the sick leave was filed over it (a cancelled entry backs nothing at filing time); the trigger-off write leaves no audit row
set local session_replication_role = replica;
update public.guard_movement_reports set review_status = 'cancelled' where id = (select v::uuid from t_x where k = 'x5173');
set local session_replication_role = origin;
-- E3d / E3e: fixtures written in CHRONOLOGICAL order (audit ids follow statement order), each audit row moved to its story time right after it is written
select pg_temp.mkg(5174); select pg_temp.mkxe(5174, 'swap_day_off', -10); select pg_temp.setst(5174, 'swap_day_off');
update public.guard_movement_audit set changed_at = now() - interval '10 days' where changed_at = now() and COALESCE(new_row, old_row)->>'guard_id' = pg_temp.g(5174)::text;
update public.employees_status_audit set changed_at = now() - interval '10 days' where employee_id = pg_temp.g(5174) and changed_at = now();
select pg_temp.setst(5174, 'on_duty');
update public.employees_status_audit set changed_at = now() - interval '9 days' where employee_id = pg_temp.g(5174) and changed_at = now();
select pg_temp.setst(5174, 'on_vacation_leave');
update public.employees_status_audit set changed_at = now() - interval '4 days' where employee_id = pg_temp.g(5174) and changed_at = now();
insert into t_x values ('sl5174', pg_temp.mksl(5174, 'on_vacation_leave')::text); select pg_temp.setst(5174, 'on_sick_leave');
update public.guard_movement_audit set changed_at = now() - interval '2 days' where movement_id = (select v::uuid from t_x where k = 'sl5174');
update public.employees_status_audit set changed_at = now() - interval '2 days' where employee_id = pg_temp.g(5174) and changed_at = now();
select pg_temp.mkg(5175); select pg_temp.setst(5175, 'on_vacation_leave');
update public.employees_status_audit set changed_at = now() - interval '4 days' where employee_id = pg_temp.g(5175) and changed_at = now();
insert into t_x values ('sl5175', pg_temp.mksl(5175, 'on_vacation_leave')::text); select pg_temp.setst(5175, 'on_sick_leave');
update public.guard_movement_audit set changed_at = now() - interval '2 days' where movement_id = (select v::uuid from t_x where k = 'sl5175');
update public.employees_status_audit set changed_at = now() - interval '2 days' where employee_id = pg_temp.g(5175) and changed_at = now();
select pg_temp.setst(5175, 'on_duty');   -- the roster transaction began before the sick leave's but wrote after it (it waited on the guard row): written later, stamped earlier
update public.employees_status_audit set changed_at = now() - interval '3 days' where employee_id = pg_temp.g(5175) and changed_at = now();
select pg_temp.setst(5175, 'on_sick_leave');
-- E3f (R11-B1, 5176): a standalone swap, a sick leave over it cancelled (arm 2 writes the swap back: a real write at now()), the swap then EXPIRES, a second sick leave cancelled: the swap was backed, so it is not trusted
select pg_temp.mkg(5176); select pg_temp.mkxe(5176, 'swap_day_off', 0); select pg_temp.setst(5176, 'swap_day_off');
update public.guard_movement_audit set changed_at = now() - interval '1 day' where changed_at = now() and COALESCE(new_row, old_row)->>'guard_id' = pg_temp.g(5176)::text;
update public.employees_status_audit set changed_at = now() - interval '1 day' where employee_id = pg_temp.g(5176) and changed_at = now();
insert into t_x values ('sl5176a', pg_temp.mksl(5176, 'swap_day_off')::text); select pg_temp.setst(5176, 'on_sick_leave');
update public.guard_movement_audit set changed_at = now() - interval '1 day' where changed_at = now() and COALESCE(new_row, old_row)->>'guard_id' = pg_temp.g(5176)::text;
update public.employees_status_audit set changed_at = now() - interval '1 day' where employee_id = pg_temp.g(5176) and changed_at = now();
select pg_temp.as_user('a8a8a8a8-0000-4000-8000-0000000000a1'); set local role authenticated;
insert into t_x values ('e3_f1', pg_temp.cx((select v::uuid from t_x where k = 'sl5176a'), 5176, 'swap_day_off'));
reset role;
set local session_replication_role = replica;
update public.guard_movement_reports set effective_date = pg_temp.d(-1) where guard_id = pg_temp.g(5176) and movement_type = 'swap_day_off';
set local session_replication_role = origin;
insert into t_x values ('sl5176b', pg_temp.mksl(5176, 'swap_day_off')::text); select pg_temp.setst(5176, 'on_sick_leave');
-- E3g (R12-B1, 5177) / E3h (R12-B2, 5178): a standalone swap applied 3 days ago and expired; the roster then writes a vacation over it (no on-duty write between; 5178: stamped 4 days ago, a transaction that began before the swap), a sick leave over the vacation
select pg_temp.mkg(5177); select pg_temp.mkxe(5177, 'swap_day_off', 0); select pg_temp.setst(5177, 'swap_day_off');
update public.guard_movement_audit set changed_at = now() - interval '3 days' where changed_at = now() and COALESCE(new_row, old_row)->>'guard_id' = pg_temp.g(5177)::text;
update public.employees_status_audit set changed_at = now() - interval '3 days' where employee_id = pg_temp.g(5177) and changed_at = now();
set local session_replication_role = replica;
update public.guard_movement_reports set effective_date = pg_temp.d(-3) where guard_id = pg_temp.g(5177) and movement_type = 'swap_day_off';
set local session_replication_role = origin;
select pg_temp.setst(5177, 'on_vacation_leave');
update public.employees_status_audit set changed_at = now() - interval '1 day' where employee_id = pg_temp.g(5177) and changed_at = now();
insert into t_x values ('sl5177', pg_temp.mksl(5177, 'on_vacation_leave')::text); select pg_temp.setst(5177, 'on_sick_leave');
select pg_temp.mkg(5178); select pg_temp.mkxe(5178, 'swap_day_off', 0); select pg_temp.setst(5178, 'swap_day_off');
update public.guard_movement_audit set changed_at = now() - interval '3 days' where changed_at = now() and COALESCE(new_row, old_row)->>'guard_id' = pg_temp.g(5178)::text;
update public.employees_status_audit set changed_at = now() - interval '3 days' where employee_id = pg_temp.g(5178) and changed_at = now();
set local session_replication_role = replica;
update public.guard_movement_reports set effective_date = pg_temp.d(-3) where guard_id = pg_temp.g(5178) and movement_type = 'swap_day_off';
set local session_replication_role = origin;
select pg_temp.setst(5178, 'on_vacation_leave');
update public.employees_status_audit set changed_at = now() - interval '4 days' where employee_id = pg_temp.g(5178) and changed_at = now();
insert into t_x values ('sl5178', pg_temp.mksl(5178, 'on_vacation_leave')::text); select pg_temp.setst(5178, 'on_sick_leave');
-- E3i (R13-B1, 5179): the swap is written first and stamped 1 day ago; the sick leave is written second and stamped 2 days ago (its transaction began earlier)
select pg_temp.mkg(5179); select pg_temp.mkxe(5179, 'swap_day_off', 0); select pg_temp.setst(5179, 'swap_day_off');
update public.guard_movement_audit set changed_at = now() - interval '1 day' where changed_at = now() and COALESCE(new_row, old_row)->>'guard_id' = pg_temp.g(5179)::text;
update public.employees_status_audit set changed_at = now() - interval '1 day' where employee_id = pg_temp.g(5179) and changed_at = now();
insert into t_x values ('sl5179', pg_temp.mksl(5179, 'swap_day_off')::text); select pg_temp.setst(5179, 'on_sick_leave');
update public.guard_movement_audit set changed_at = now() - interval '2 days' where movement_id = (select v::uuid from t_x where k = 'sl5179');
update public.employees_status_audit set changed_at = now() - interval '2 days' where employee_id = pg_temp.g(5179) and changed_at = now();
set local session_replication_role = replica;
update public.guard_movement_reports set effective_date = pg_temp.d(-3) where guard_id = pg_temp.g(5179) and movement_type = 'swap_day_off';
set local session_replication_role = origin;
-- E3j (R13-B2, 5180): roster swap (6 days ago), the same-status swap entry (writes no status row; its movement is stamped 3 days ago), then the roster's vacation write (written after the entry, stamped 5 days ago: its transaction began earlier), the sick leave (1 day ago)
select pg_temp.mkg(5180); select pg_temp.setst(5180, 'swap_day_off');
update public.employees_status_audit set changed_at = now() - interval '6 days' where employee_id = pg_temp.g(5180) and changed_at = now();
select pg_temp.mkxe(5180, 'swap_day_off', 0); select pg_temp.setst(5180, 'swap_day_off');
update public.guard_movement_audit set changed_at = now() - interval '3 days' where changed_at = now() and COALESCE(new_row, old_row)->>'guard_id' = pg_temp.g(5180)::text;
select pg_temp.setst(5180, 'on_vacation_leave');
update public.employees_status_audit set changed_at = now() - interval '5 days' where employee_id = pg_temp.g(5180) and changed_at = now();
insert into t_x values ('sl5180', pg_temp.mksl(5180, 'on_vacation_leave')::text); select pg_temp.setst(5180, 'on_sick_leave');
update public.guard_movement_audit set changed_at = now() - interval '1 day' where movement_id = (select v::uuid from t_x where k = 'sl5180');
update public.employees_status_audit set changed_at = now() - interval '1 day' where employee_id = pg_temp.g(5180) and changed_at = now();
set local session_replication_role = replica;
update public.guard_movement_reports set effective_date = pg_temp.d(-3) where guard_id = pg_temp.g(5180) and movement_type = 'swap_day_off';
set local session_replication_role = origin;
select pg_temp.as_user('a8a8a8a8-0000-4000-8000-0000000000a1'); set local role authenticated;
insert into t_x values ('e3_a', pg_temp.cx((select v::uuid from t_x where k = 'sl5170'), 5170, 'on_vacation_leave')),
  ('e3_ab', pg_temp.bub((select v::uuid from t_x where k = 'sl5171'), 5171)),
  ('e3_b', pg_temp.cx((select v::uuid from t_x where k = 'sl5172'), 5172, 'on_vacation_leave')),
  ('e3_c', pg_temp.cx((select v::uuid from t_x where k = 'sl5173'), 5173, 'on_vacation_leave')),
  ('e3_d', pg_temp.cx((select v::uuid from t_x where k = 'sl5174'), 5174, 'on_vacation_leave')),
  ('e3_e', pg_temp.cx((select v::uuid from t_x where k = 'sl5175'), 5175, 'on_vacation_leave')),
  ('e3_f2', pg_temp.cx((select v::uuid from t_x where k = 'sl5176b'), 5176, 'swap_day_off')),
  ('e3_g', pg_temp.cx((select v::uuid from t_x where k = 'sl5177'), 5177, 'on_vacation_leave')),
  ('e3_h', pg_temp.cx((select v::uuid from t_x where k = 'sl5178'), 5178, 'on_vacation_leave')),
  ('e3_i', pg_temp.cx((select v::uuid from t_x where k = 'sl5179'), 5179, 'swap_day_off')),
  ('e3_j', pg_temp.cx((select v::uuid from t_x where k = 'sl5180'), 5180, 'on_vacation_leave'));
reset role;
select is((select v from t_x where k = 'e3_a'), 'committed:on_vacation_leave@1', '#3291 E3a BUG: a leave nothing ever backed (a roster-written vacation) is restored when the sick leave over it is cancelled, not ended');
select is((select v from t_x where k = 'e3_ab'), 'true::on_vacation_leave@1', '#3291 E3a BUG: the same through the bulk undo');
select is((select v from t_x where k = 'e3_b'), 'committed:on_duty@1', '#3291 E3b: an unbacked leave followed by a recorded on-duty write (no movement behind it) is over: on duty');
select is((select v from t_x where k = 'e3_c'), 'committed:on_duty@1', '#3291 E3c: a leave that WAS backed by a Movements-page entry cancelled since is not trusted: on duty, as before');
select is((select v from t_x where k = 'e3_d'), 'committed:on_vacation_leave@1', '#3291 E3d BUG (R10-B1): a day-off movement from before an earlier return to duty is outside the roster vacation''s period: the vacation is restored, not ended');
select is((select v from t_x where k = 'e3_e'), 'committed:on_duty@1', '#3291 E3e BUG (R10-B2): a return to duty written after the sick leave but stamped before it (transaction start) is a return: on duty, the vacation is not revived');

select is((select v from t_x where k = 'e3_f1') || '|' || (select v from t_x where k = 'e3_f2'), 'committed:swap_day_off@1|committed:on_duty@1', '#3291 E3f BUG (R11-B1): an earlier cancel''s restore write of the swap is not the start of the leave period: the swap that expired since was backed, so the second cancel puts the guard on duty, not back on the expired swap');

select is((select v from t_x where k = 'e3_g'), 'committed:on_vacation_leave@1', '#3291 E3g BUG (R12-B1): a roster vacation written straight over an expired swap is bounded by that roster write (no on-duty write needed): the swap is no backer, the vacation is restored, not ended');
select is((select v from t_x where k = 'e3_h'), 'committed:on_vacation_leave@1', '#3291 E3h BUG (R12-B2): a roster write stamped before the swap (its transaction began earlier) but written after it is after the swap in the guard''s write order: the expired swap is no backer, the vacation is restored');

select is((select v from t_x where k = 'e3_i'), 'committed:on_duty@1', '#3291 E3i BUG (R13-B1): a swap written before the sick leave by a transaction that started after it is a backer in the guard''s write order: once it has expired the cancel puts the guard on duty, not back on the expired swap');
select is((select v from t_x where k = 'e3_j'), 'committed:on_vacation_leave@1', '#3291 E3j BUG (R13-B2): a same-status swap entry (no status row) stamped after a roster vacation write that came later is no backer of a vacation: the cancel restores the vacation, not on duty');
-- ======================================================================================================================
-- 20. #3291 R13 (plan v3.2): the apply stamps, the restore notes and their trust boundary (allow + deny), structure
-- ======================================================================================================================
--   Failure caught by each: (a) a column / table / function shipped with the wrong shape, nullability, RLS or grant (a session role could read or write the notes, the stamps or the cutover); (b) an apply event over a roster leave
--   stamped with no verdict, or a non-apply event stamped (the readers' APPLY definition drifted); (c) the real undo writer (gm_commit_transition) NOT writing the note its later cancel reads; (d) a forged note: a session calling the
--   helper directly, even right after its own status write in the same transaction (the GraphQL shape), writing a row.
select is((select count(*)::int from pg_attribute a where a.attrelid = 'public.guard_movement_audit'::regclass and not a.attisdropped and not a.attnotnull and ((a.attname = 'status_seq' and a.atttypid = 'bigint'::regtype) or (a.attname = 'leave_source' and a.atttypid = 'text'::regtype))), 2, 'R13 structure: status_seq (bigint) and leave_source (text) are nullable audit columns');
select is((select count(*)::int from public.gm_leave_source_cutover), 1, 'R13 structure: the cutover table holds exactly one row');
select is((select c.relrowsecurity::text || ':' || (select count(*) from pg_policy p where p.polrelid = c.oid)::text from pg_class c where c.oid = 'public.gm_leave_restore_note'::regclass), 'true:0', 'R13 structure: the note table has RLS on and no policy');
select is((select count(*)::int from unnest(array['anon', 'authenticated', 'service_role']) r where has_table_privilege(r, 'public.gm_leave_restore_note', 'SELECT, INSERT, UPDATE, DELETE') or has_table_privilege(r, 'public.gm_leave_source_cutover', 'SELECT, INSERT, UPDATE, DELETE')), 0, 'R13 structure: no session role holds any grant on the note or cutover table');
select is((select has_function_privilege('authenticated', 'public.gm_movement_event_stamp(text,jsonb,jsonb)', 'EXECUTE') or has_function_privilege('service_role', 'public.gm_movement_event_stamp(text,jsonb,jsonb)', 'EXECUTE') or has_function_privilege('anon', 'public.gm_movement_event_stamp(text,jsonb,jsonb)', 'EXECUTE')), false, 'R13 structure: the stamp function is not callable by a session role');
select is((select string_agg(p.proname || ':' || p.prosecdef::text || ':' || array_to_string(p.proconfig, '+'), '|' order by p.proname) from pg_proc p where p.pronamespace = 'public'::regnamespace and p.proname in ('gm_note_leave_restore', 'snapshot_guard_movement', 'revert_awol_unverified', 'gm_revert_request_restoring_guard', 'gm_revert_request_bound')),
  'gm_note_leave_restore:true:search_path=public, pg_temp|gm_revert_request_bound:true:search_path=""+lock_timeout=5s|gm_revert_request_restoring_guard:false:search_path=public, pg_temp+lock_timeout=5s|revert_awol_unverified:true:search_path=public|snapshot_guard_movement:true:search_path=public', 'R13 structure: the note helper, the audit trigger, the AWOL revert and the re-created request undo (#2900 PR 4) are DEFINER with their SETs, the wrapper is still INVOKER with both SETs');
-- (b) / (c): a roster vacation (no request, no entry), a sick leave filed over it (APPLY event), a plain edit of the sick leave (not an APPLY event), the sick leave cancelled through the real commit RPC
select pg_temp.mkg(5191); select pg_temp.setst(5191, 'on_vacation_leave'); insert into t_x values ('sl5191', pg_temp.mksl(5191, 'on_vacation_leave')::text); select pg_temp.setst(5191, 'on_sick_leave');
update public.guard_movement_reports set notes = 'R13 edit' where id = (select v::uuid from t_x where k = 'sl5191');
select pg_temp.as_user('a8a8a8a8-0000-4000-8000-0000000000a1'); set local role authenticated;
insert into t_x values ('r13_cx', pg_temp.cx((select v::uuid from t_x where k = 'sl5191'), 5191, 'on_vacation_leave'));
reset role;
select is((select a.leave_source || ':' || (a.status_seq = (select max(s.id) from public.employees_status_audit s where s.employee_id = pg_temp.g(5191)) - 2)::text from public.guard_movement_audit a where a.movement_id = (select v::uuid from t_x where k = 'sl5191') and a.op = 'insert'), 'unbacked:true',
  'R13 stamp: the sick leave filed over a roster vacation is stamped unbacked, at the guard''s write position before its own status write (the sick write and the restore are the two later rows)');
select is((select count(*)::int from public.guard_movement_audit a where a.movement_id = (select v::uuid from t_x where k = 'sl5191') and a.op = 'update' and a.changed_fields = array['rev', 'notes'] and a.status_seq is null and a.leave_source is null), 1, 'R13 stamp: a plain edit is not an APPLY event: both stamps stay NULL (the edit changed the row version rev, added by 20270302100300, and notes; nothing else; jsonb lists the shorter key first)');
select is((select v from t_x where k = 'r13_cx'), 'committed:on_vacation_leave@1', 'R13 undo: the cancel of the sick leave over the roster vacation restores the vacation');
select is((select n.writer || ':' || n.source || ':' || n.leave || ':' || (n.status_audit_id = (select max(s.id) from public.employees_status_audit s where s.employee_id = pg_temp.g(5191)))::text from public.gm_leave_restore_note n where n.guard_id = pg_temp.g(5191)), 'commit_transition:unbacked:on_vacation_leave:true',
  'R13 note: the real undo writer noted the leave it wrote back (unbacked) against the status row it wrote');
-- (d) a session calls the helper directly, right after its own status write in the same transaction: nothing is written
select pg_temp.mkg(5192);
select pg_temp.as_user('a8a8a8a8-0000-4000-8000-0000000000a1'); set local role authenticated;
update public.employees set status = 'swap_day_off' where id = pg_temp.g(5192);
insert into t_x values ('r13_forge', coalesce(public.gm_note_leave_restore(pg_temp.g(5192), 'swap_day_off', 'backed', null, 'request_undo')::text, 'NULL'));
select is((select v from t_x where k = 'r13_forge'), 'NULL', 'R13 deny: a direct call of the note helper by an admin session, right after its own status write, returns NULL (the caller gate refuses a non-writer stack)');
select throws_ok($$select public.gm_note_leave_restore(null, 'swap_day_off', 'maybe', null, 'request_undo')$$, '22023', null, 'R13 deny: a source outside backed / unbacked raises 22023');
select throws_ok($$select * from public.gm_leave_restore_note$$, '42501', null, 'R13 deny: a session cannot read the note table');
select throws_ok($$select * from public.gm_leave_source_cutover$$, '42501', null, 'R13 deny: a session cannot read the cutover table');
select throws_ok($$select * from public.gm_movement_event_stamp('insert', null, '{}'::jsonb)$$, '42501', null, 'R13 deny: a session cannot call the stamp function');
select is(pg_temp.try_dml_msg('update public.guard_movement_audit set leave_source = ''backed'' where movement_id = ''' || (select v from t_x where k = 'sl5191') || '''::uuid'), 'ok:0', 'R13 deny: an admin session changes 0 rows of the audit stamps (no write policy)');
reset role;
select is((select count(*)::int from public.gm_leave_restore_note where guard_id = pg_temp.g(5192)), 0, 'R13 deny: the forged call wrote no note row');

-- 21. The positive proof of the caller gate for every writer (plpgsql is not checked at CREATE, so each writer's PERFORM must really run, and the gate must admit its stack):
--   Failure caught: a writer whose call frame the gate does not match (a typo in a signature, a changed PERFORM shape) silently writes NO note, and every later cancel falls back to the guess of before.
-- bulk undo: guard 5171 (E3a-bulk) was cancelled through bulk_undo_guard_movement_rows above
select is((select n.writer || ':' || n.source from public.gm_leave_restore_note n where n.guard_id = pg_temp.g(5171)), 'bulk_undo:unbacked', 'R13 gate: the real bulk undo noted the roster vacation it wrote back (unbacked)');
-- request undo (gm_revert_request_bound, the app path since #2900 PR 4): a swap request undone while a vacation request still holds: it writes the vacation (a real status write) and notes it backed; the no-op case (u20, the guard already on that vacation) writes no note
select pg_temp.mkg(5301); select pg_temp.mkdo(5302, 5301, 'swap_day_off', 0); select pg_temp.mkvl(5303, 5301, -1, 2); select pg_temp.setst(5301, 'swap_day_off');
select pg_temp.as_user('a8a8a8a8-0000-4000-8000-0000000000a1'); set local role authenticated;
insert into t_x values ('r13_w', pg_temp.out(5302, 5301, 'cancelled'));
reset role;
select is((select v from t_x where k = 'r13_w') || '|' || (select n.writer || ':' || n.source || ':' || n.leave from public.gm_leave_restore_note n where n.guard_id = pg_temp.g(5301)), 'restored:on_vacation_leave@1:cancelled|request_undo:backed:on_vacation_leave', 'R13 gate: the real request undo (gm_revert_request_bound) wrote the holder''s vacation and noted it backed');
select pg_temp.mkg(5304); select pg_temp.mkdo(5305, 5304, 'swap_day_off', 0); select pg_temp.mkvl(5306, 5304, -1, 2);
update public.employees_status_audit set changed_at = now() - interval '1 day' where employee_id = pg_temp.g(5304);   -- the guard's writes belong to an earlier transaction: the undo's write below is then a real no-op, not a row of this one
select pg_temp.as_user('a8a8a8a8-0000-4000-8000-0000000000a1'); set local role authenticated;
insert into t_x values ('r13_noop', pg_temp.out(5305, 5304, 'cancelled'));
reset role;
select is((select v from t_x where k = 'r13_noop') || '|' || (select count(*) from public.gm_leave_restore_note where guard_id = pg_temp.g(5304))::text, 'restored:on_vacation_leave@1:cancelled|0', 'R13 note: a request undo whose status write is a no-op (the guard is already on that vacation) makes no status row, so no note (the stint keeps its own provenance)');
-- revert_awol_unverified, the real function: over a roster swap (nothing backs it), over a swap entry that still holds, and over a non-leave prior (sick leave: no note)
select pg_temp.mkg(5310); select pg_temp.setst(5310, 'swap_day_off'); insert into t_x values ('src5310', pg_temp.mvx(5310, 0, 'swap_day_off', false)::text);
insert into t_x values ('aw5310', public.apply_awol_unverified(pg_temp.g(5310), (select v::uuid from t_x where k = 'src5310'))::text);
insert into t_x values ('rv5310', public.revert_awol_unverified((select v::uuid from t_x where k = 'aw5310'))::text);
select pg_temp.mkg(5311); insert into t_x values ('src5311', pg_temp.mkxe(5311, 'swap_day_off', 0)::text); select pg_temp.setst(5311, 'swap_day_off');
insert into t_x values ('aw5311', public.apply_awol_unverified(pg_temp.g(5311), (select v::uuid from t_x where k = 'src5311'))::text);
insert into t_x values ('rv5311', public.revert_awol_unverified((select v::uuid from t_x where k = 'aw5311'))::text);
select pg_temp.mkg(5312); select pg_temp.setst(5312, 'on_sick_leave'); insert into t_x values ('src5312', pg_temp.mvx(5312, 0, 'on_sick_leave', false)::text);
insert into t_x values ('aw5312', public.apply_awol_unverified(pg_temp.g(5312), (select v::uuid from t_x where k = 'src5312'))::text);
insert into t_x values ('rv5312', public.revert_awol_unverified((select v::uuid from t_x where k = 'aw5312'))::text);
select is((select v from t_x where k = 'rv5310') || ':' || pg_temp.gst(5310) || '|' || (select n.writer || ':' || n.source from public.gm_leave_restore_note n where n.guard_id = pg_temp.g(5310)), 'true:swap_day_off@1|awol_revert:unbacked', 'R13 gate: the real AWOL revert over a roster swap noted it unbacked (the verdict recorded when the AWOL was applied)');
select is((select v from t_x where k = 'rv5311') || ':' || pg_temp.gst(5311) || '|' || (select n.writer || ':' || n.source from public.gm_leave_restore_note n where n.guard_id = pg_temp.g(5311)), 'true:swap_day_off@1|awol_revert:backed', 'R13 gate: the real AWOL revert over a swap entry that still holds noted it backed');
select is((select v from t_x where k = 'rv5312') || ':' || pg_temp.gst(5312) || '|' || (select count(*) from public.gm_leave_restore_note n where n.guard_id = pg_temp.g(5312))::text, 'true:on_sick_leave@1|0', 'R13 gate: the real AWOL revert over a non-leave prior (sick leave) writes no note');
-- the stamp's update and delete branches: an update that turns applied_to_status on is stamped, a delete event is not
select pg_temp.mkg(5320); insert into t_x values ('mv5320', pg_temp.mvx(5320, 0, 'swap_day_off', false)::text);
update public.guard_movement_reports set applied_to_status = true where id = (select v::uuid from t_x where k = 'mv5320');
delete from public.guard_movement_reports where id = (select v::uuid from t_x where k = 'mv5320');
select is((select count(*)::int from public.guard_movement_audit a where a.movement_id = (select v::uuid from t_x where k = 'mv5320') and a.op = 'update' and a.changed_fields @> array['applied_to_status'] and a.status_seq is not null), 1, 'R13 stamp: an update that turns applied_to_status on is an APPLY event and is stamped');
select is((select count(*)::int from public.guard_movement_audit a where a.movement_id = (select v::uuid from t_x where k = 'mv5320') and a.op = 'delete' and a.status_seq is null and a.leave_source is null), 1, 'R13 stamp: a delete event carries no stamps');

-- 22. Behaviour of the recorded verdicts and notes (R13 plan v3.2 sections 4 / 5; fixtures 5400+; each story step is its own statement, write order = statement order, one transaction so the notes' now() gate holds)
create function pg_temp.mkp(p_gd int, p_type text, p_prior text) returns uuid language sql as $f$
  insert into public.guard_movement_reports (submitted_by, guard_id, detachment_id, movement_type, effective_date, expected_return, review_status, applied_to_status, prior_status, prior_detachment_id)
  values ('a8a8a8a8-0000-4000-8000-0000000000a3', pg_temp.g(p_gd), pg_temp.dt(1), p_type, pg_temp.d(0), pg_temp.d(0), 'acknowledged', true, p_prior, pg_temp.dt(1)) returning id $f$;
-- the single cancel with the guard's expected status given (cx fixes it to on_sick_leave)
create function pg_temp.cxg(p_mid uuid, p_gd int, p_send text, p_exp text) returns text language plpgsql as $f$
declare r jsonb;
begin
  r := pg_temp.core_cr(jsonb_build_object('id', p_mid, 'from', 'acknowledged', 'update', jsonb_build_object('review_status', 'cancelled'),
    'employee', jsonb_build_object('id', pg_temp.g(p_gd), 'status', p_send, 'expected_status', p_exp), 'linked', null,
    'audit', jsonb_build_object('from_status', 'acknowledged', 'to_status', 'cancelled', 'actor_id', 'a8a8a8a8-0000-4000-8000-0000000000a1', 'actor_role', 'admin', 'reason', 'pgtap')));
  return coalesce(r->>'status', '?') || ':' || pg_temp.gst(p_gd);
exception when others then return 'ERR' || sqlstate || ':' || pg_temp.gst(p_gd); end $f$;
-- P1-1 nested undo, single (5400) and bulk (5401): roster swap r0, sick A r1 (over the swap), swap entry B r2 (over the sick leave), B undone (back to sick, r3), A undone (the swap back, r4: its note says unbacked), sick C filed over that swap, C cancelled.
--   Failure caught: the undone swap entry B counted as a backer of the swap it only passed through, so C's cancel put the guard on duty and ended a roster swap nothing ever backed.
select pg_temp.mkg(5400); select pg_temp.setst(5400, 'swap_day_off'); insert into t_x values ('a5400', pg_temp.mksl(5400, 'swap_day_off')::text); select pg_temp.setst(5400, 'on_sick_leave');
insert into t_x values ('b5400', pg_temp.mkp(5400, 'swap_day_off', 'on_sick_leave')::text); select pg_temp.setst(5400, 'swap_day_off');
select pg_temp.mkg(5401); select pg_temp.setst(5401, 'swap_day_off'); insert into t_x values ('a5401', pg_temp.mksl(5401, 'swap_day_off')::text); select pg_temp.setst(5401, 'on_sick_leave');
insert into t_x values ('b5401', pg_temp.mkp(5401, 'swap_day_off', 'on_sick_leave')::text); select pg_temp.setst(5401, 'swap_day_off');
select pg_temp.as_user('a8a8a8a8-0000-4000-8000-0000000000a1'); set local role authenticated;
insert into t_x values ('p11_b', pg_temp.cxg((select v::uuid from t_x where k = 'b5400'), 5400, 'on_sick_leave', 'swap_day_off')), ('p11_bb', pg_temp.bub((select v::uuid from t_x where k = 'b5401'), 5401));
insert into t_x values ('p11_a', pg_temp.cx((select v::uuid from t_x where k = 'a5400'), 5400, 'swap_day_off')), ('p11_ab', pg_temp.bub((select v::uuid from t_x where k = 'a5401'), 5401));
reset role;
insert into t_x values ('c5400', pg_temp.mksl(5400, 'swap_day_off')::text); select pg_temp.setst(5400, 'on_sick_leave');
insert into t_x values ('c5401', pg_temp.mksl(5401, 'swap_day_off')::text); select pg_temp.setst(5401, 'on_sick_leave');
select pg_temp.as_user('a8a8a8a8-0000-4000-8000-0000000000a1'); set local role authenticated;
insert into t_x values ('p11_c', pg_temp.cx((select v::uuid from t_x where k = 'c5400'), 5400, 'swap_day_off')), ('p11_cb', pg_temp.bub((select v::uuid from t_x where k = 'c5401'), 5401));
reset role;
select is((select v from t_x where k = 'p11_a') || '|' || (select v from t_x where k = 'p11_ab'), 'committed:swap_day_off@1|true::swap_day_off@1', 'R13 P1-1: undoing the sick leave A after the swap entry B over it was undone puts the roster swap back, single and bulk');
select is((select string_agg(n.writer || ':' || n.source, ',' order by n.writer) from public.gm_leave_restore_note n where n.guard_id in (pg_temp.g(5400), pg_temp.g(5401))), 'bulk_undo:unbacked,bulk_undo:unbacked,commit_transition:unbacked,commit_transition:unbacked', 'R13 P1-1: the undo of A and the later undo of C each noted the swap they wrote back as unbacked (the apply verdict), by their own writer');
select is((select v from t_x where k = 'p11_c') || '|' || (select v from t_x where k = 'p11_cb'), 'committed:swap_day_off@1|true::swap_day_off@1', 'R13 P1-1: a sick leave filed over that restored swap and cancelled restores the swap again (the undone entry B is outside the stint), single and bulk');
-- E3k (control, 5410): a same-status VACATION entry over a roster vacation backs it: the sick leave over it, the entry cancelled, the sick leave cancelled: on duty.
--   Failure caught: the type match went too strict and ignored a backer of the same type that only stamped (no status row), so a backed vacation was restored forever.
select pg_temp.mkg(5410); select pg_temp.setst(5410, 'on_vacation_leave'); insert into t_x values ('e5410', pg_temp.mkp(5410, 'on_vacation_leave', 'on_vacation_leave')::text);
insert into t_x values ('s5410', pg_temp.mksl(5410, 'on_vacation_leave')::text); select pg_temp.setst(5410, 'on_sick_leave');
set local session_replication_role = replica;
update public.guard_movement_reports set review_status = 'cancelled' where id = (select v::uuid from t_x where k = 'e5410');
set local session_replication_role = origin;
select pg_temp.as_user('a8a8a8a8-0000-4000-8000-0000000000a1'); set local role authenticated;
insert into t_x values ('e3k', pg_temp.cx((select v::uuid from t_x where k = 's5410'), 5410, 'on_vacation_leave'));
reset role;
select is((select v from t_x where k = 'e3k'), 'committed:on_duty@1', 'R13 E3k: a same-type entry over the roster vacation backed it, so after the entry is cancelled the sick leave''s cancel puts the guard on duty');
-- N6 (negative control, 5420): gm_delete_movement of a live movement writes no status, so it leaves no note and no stamp.
--   Failure caught: a movement-only delete posing as a restore (a note or a stamp written by the delete path).
select pg_temp.mkg(5420); select pg_temp.setst(5420, 'on_vacation_leave'); insert into t_x values ('s5420', pg_temp.mksl(5420, 'on_vacation_leave')::text); select pg_temp.setst(5420, 'on_sick_leave');
insert into t_x values ('n6_before', (select count(*)::text || ':' || count(a.status_seq)::text from public.guard_movement_audit a where a.movement_id = (select v::uuid from t_x where k = 's5420')));
insert into t_x values ('n6_del', pg_temp.gdel((select v::uuid from t_x where k = 's5420')));
select is((select count(*) from public.gm_leave_restore_note n where n.guard_id = pg_temp.g(5420))::text || '|' || (select v from t_x where k = 'n6_before') || '|' || (select count(*)::text || ':' || count(a.status_seq)::text from public.guard_movement_audit a where a.movement_id = (select v::uuid from t_x where k = 's5420') and a.op <> 'delete') || '|' || (select count(*) from public.guard_movement_audit a where a.movement_id = (select v::uuid from t_x where k = 's5420') and a.op = 'delete' and a.status_seq is null and a.leave_source is null)::text, '0|1:1|1:1|1', 'R13 N6: deleting a live movement leaves no note, the apply stamps it had are unchanged and its delete event carries none');
-- legacy (5430-5432): an APPLY event with NULL stamps (applied before this change) answers as before; a note with a NULL source gives no verdict; a stint older than the cutover with an unstamped same-type entry gives no verdict.
--   Failure caught: a legacy row read as 'unbacked' (restoring a leave the old text would end) or a half-recorded note read as a verdict.
select pg_temp.mkg(5430); select pg_temp.setst(5430, 'on_vacation_leave'); insert into t_x values ('s5430', pg_temp.mksl(5430, 'on_vacation_leave')::text); select pg_temp.setst(5430, 'on_sick_leave');
update public.guard_movement_audit set status_seq = null, leave_source = null where movement_id = (select v::uuid from t_x where k = 's5430');
select pg_temp.mkg(5431); select pg_temp.setst(5431, 'on_vacation_leave');
insert into public.gm_leave_restore_note (status_audit_id, guard_id, leave, source, writer) select max(s.id), pg_temp.g(5431), 'on_vacation_leave', null, 'commit_transition' from public.employees_status_audit s where s.employee_id = pg_temp.g(5431);
insert into t_x values ('s5431', pg_temp.mksl(5431, 'on_vacation_leave')::text);
insert into t_x values ('cut0', (select status_audit_id::text from public.gm_leave_source_cutover));
update public.gm_leave_source_cutover set status_audit_id = 9223372036854775807;
select pg_temp.mkg(5432); select pg_temp.setst(5432, 'on_vacation_leave'); insert into t_x values ('x5432', pg_temp.mkp(5432, 'on_vacation_leave', 'on_vacation_leave')::text);
update public.guard_movement_audit set status_seq = null, leave_source = null where movement_id = (select v::uuid from t_x where k = 'x5432');
set local session_replication_role = replica;
update public.guard_movement_reports set review_status = 'cancelled' where id = (select v::uuid from t_x where k = 'x5432');   -- no longer a holder: only the legacy rule can speak
set local session_replication_role = origin;
insert into t_x values ('s5432', pg_temp.mksl(5432, 'on_vacation_leave')::text);
update public.gm_leave_source_cutover set status_audit_id = (select v::bigint from t_x where k = 'cut0');
select pg_temp.setst(5431, 'on_sick_leave'); select pg_temp.setst(5432, 'on_sick_leave');
select pg_temp.as_user('a8a8a8a8-0000-4000-8000-0000000000a1'); set local role authenticated;
insert into t_x values ('leg_a', pg_temp.cx((select v::uuid from t_x where k = 's5430'), 5430, 'on_vacation_leave'));
reset role;
select is((select v from t_x where k = 'leg_a'), 'committed:on_vacation_leave@1', 'R13 legacy: an unstamped apply event of a roster vacation is judged by the text of before the stamps (restored)');
select is((select coalesce(a.leave_source, 'NULL') from public.guard_movement_audit a where a.movement_id = (select v::uuid from t_x where k = 's5431') and a.op = 'insert'), 'NULL', 'R13 legacy: a leave whose restore note has a NULL source (undecided) gives the movement filed over it no verdict');
select is((select coalesce(a.leave_source, 'NULL') from public.guard_movement_audit a where a.movement_id = (select v::uuid from t_x where k = 's5432') and a.op = 'insert'), 'NULL', 'R13 legacy: a stint from before the cutover with an unstamped entry of the same leave type gives no verdict');

-- 23. The AWOL revert's note read back by a later cancel; N1 (the request deleted, and the movement kept by a foreign key); N3 (the holder shortened between the decision and the write)
-- AWOL (5310 roster swap, 5311 swap entry that then ends): a sick leave filed over the swap the revert wrote back, cancelled.
--   Failure caught: the revert's note lost or wrong: an AWOL reverted over a roster swap must not make a later cancel end the swap, and one reverted over an entry that has ended must (backed and since ended).
insert into t_x values ('sw5310', pg_temp.mksl(5310, 'swap_day_off')::text); select pg_temp.setst(5310, 'on_sick_leave');
set local session_replication_role = replica;
update public.guard_movement_reports set effective_date = pg_temp.d(-3) where id = (select v::uuid from t_x where k = 'src5311');
set local session_replication_role = origin;
insert into t_x values ('sw5311', pg_temp.mksl(5311, 'swap_day_off')::text); select pg_temp.setst(5311, 'on_sick_leave');
-- N1 (5340: request deleted, 5342: the foreign key keeps the movement): a swap request and a vacation request of one guard, the vacation request cancelled through the wrapper while the swap covers today (it writes the swap and notes it backed)
select pg_temp.mkg(5340); select pg_temp.mkdo(5340, 5340, 'swap_day_off', 0); select pg_temp.mkvl(5341, 5340, -1, 2);
select pg_temp.mkg(5342); select pg_temp.mkdo(5342, 5342, 'swap_day_off', 0); select pg_temp.mkvl(5343, 5342, -1, 2);
insert into public.awol_cases (employee_id, closing_movement_id) values (pg_temp.g(5342), pg_temp.mvof(5343));
select pg_temp.as_user('a8a8a8a8-0000-4000-8000-0000000000a1'); set local role authenticated;
insert into t_x values ('n1_w', pg_temp.out(5341, 5340, 'cancelled')), ('n1_wfk', pg_temp.out(5343, 5342, 'cancelled'));
reset role;
delete from public.guard_requests where id = pg_temp.q(5341);   -- an admin deletes the cancelled request: its audit rows go with it, the note has no foreign key
set local session_replication_role = replica;
update public.guard_movement_reports set effective_date = pg_temp.d(-3) where guard_id in (pg_temp.g(5340), pg_temp.g(5342)) and movement_type = 'swap_day_off';
set local session_replication_role = origin;
insert into t_x values ('sw5340', pg_temp.mksl(5340, 'swap_day_off')::text); select pg_temp.setst(5340, 'on_sick_leave');
insert into t_x values ('sw5342', pg_temp.mksl(5342, 'swap_day_off')::text); select pg_temp.setst(5342, 'on_sick_leave');
-- N3 (5350): sick leave M over a roster swap while an approved vacation request covers today; the request is shortened by an editor BETWEEN the decision and the write (a test-local trigger on the movement's revert UPDATE)
select pg_temp.mkg(5350); select pg_temp.mkvl(5350, 5350, -1, 2); select pg_temp.setst(5350, 'swap_day_off');
insert into t_x values ('m5350', pg_temp.mksl(5350, 'swap_day_off')::text); select pg_temp.setst(5350, 'on_sick_leave');
create function pg_temp.n3_shorten() returns trigger language plpgsql security definer as $f$
begin update public.guard_requests set start_date = pg_temp.d(-5), end_date = pg_temp.d(-3) where id = pg_temp.q(5350); return new; end $f$;
create trigger zz_n3_shorten before update on public.guard_movement_reports for each row when (new.movement_type = 'on_sick_leave' and new.review_status = 'cancelled' and old.review_status <> 'cancelled') execute function pg_temp.n3_shorten();
select pg_temp.as_user('a8a8a8a8-0000-4000-8000-0000000000a1'); set local role authenticated;
insert into t_x values ('n3_1', pg_temp.cx((select v::uuid from t_x where k = 'm5350'), 5350, 'swap_day_off')),
  ('aw5310_c', pg_temp.cx((select v::uuid from t_x where k = 'sw5310'), 5310, 'swap_day_off')),
  ('aw5311_c', pg_temp.cx((select v::uuid from t_x where k = 'sw5311'), 5311, 'swap_day_off')),
  ('n1_c', pg_temp.cx((select v::uuid from t_x where k = 'sw5340'), 5340, 'swap_day_off')),
  ('n1_cfk', pg_temp.cx((select v::uuid from t_x where k = 'sw5342'), 5342, 'swap_day_off'));
reset role;
drop trigger zz_n3_shorten on public.guard_movement_reports;
insert into t_x values ('m5350b', pg_temp.mksl(5350, 'on_vacation_leave')::text); select pg_temp.setst(5350, 'on_sick_leave');
select pg_temp.as_user('a8a8a8a8-0000-4000-8000-0000000000a1'); set local role authenticated;
insert into t_x values ('n3_2', pg_temp.cx((select v::uuid from t_x where k = 'm5350b'), 5350, 'on_vacation_leave'));
reset role;
select is((select v from t_x where k = 'aw5310_c') || '|' || (select v from t_x where k = 'aw5311_c'), 'committed:swap_day_off@1|committed:on_duty@1', 'R13 AWOL: a sick leave over the swap an AWOL revert wrote back: the roster swap (noted unbacked) is restored, the swap of an entry that has since ended (noted backed) is not');
select is((select v from t_x where k = 'n1_w') || '|' || (select v from t_x where k = 'n1_c') || '|' || (select count(*) from public.gm_leave_restore_note n where n.guard_id = pg_temp.g(5340) and n.source = 'backed' and n.writer = 'request_undo')::text, 'restored:swap_day_off@1:cancelled|committed:on_duty@1|1', 'R13 N1: the wrapper noted the swap it wrote back (backed); the request was then deleted, and a later sick leave over that swap, after the swap ended, still goes on duty: the note does not depend on the request');
select is((select v from t_x where k = 'n1_wfk') || '|' || (select v from t_x where k = 'n1_cfk') || '|' || (select count(*) from public.gm_leave_restore_note n where n.guard_id = pg_temp.g(5342) and n.source = 'backed' and n.writer = 'request_undo')::text, 'restored:swap_day_off@1:cancelled|committed:on_duty@1|1', 'R13 N1: the same when a foreign key keeps the cancelled request''s movement: the note was written before the absorbed delete');
select is((select v from t_x where k = 'n3_1') || '|' || (select v from t_x where k = 'n3_2') || '|' || (select count(*) from public.gm_leave_restore_note n where n.guard_id = pg_temp.g(5350) and n.source = 'backed' and n.writer = 'commit_transition' and n.leave = 'on_vacation_leave')::text, 'committed:on_vacation_leave@1|committed:on_duty@1|1', 'R13 N3: the holder shortened between the decision and the write: the guard got the vacation and the note says backed (the decision, not a re-read), so a later sick leave over that vacation, after it ended, goes on duty');

-- 24. P1-3 (5460) and P1-7 L1 (5461)
--   P1-3 Failure caught: a status-first filing (the roster import writes the vacation, then files its own vacation movement over an on-duty prior) was not seen as a backer, so a cancelled sick leave restored a vacation that the filed entry had backed.
--   P1-7 L1 Failure caught: a guard INSERTED on a roster swap (no status row, no W) read as backed or undecided: the first undo must write the swap back noted unbacked so the second does too.
select pg_temp.mkg(5460); select pg_temp.setst(5460, 'on_vacation_leave'); insert into t_x values ('f5460', pg_temp.mkp(5460, 'on_vacation_leave', 'on_duty')::text);
insert into t_x values ('s5460', pg_temp.mksl(5460, 'on_vacation_leave')::text); select pg_temp.setst(5460, 'on_sick_leave');
-- R16-B2: the entry is cancelled AFTER the sick leave was filed over it (a cancelled entry backs nothing at filing time); the trigger-off write leaves no audit row
set local session_replication_role = replica;
update public.guard_movement_reports set review_status = 'cancelled' where id = (select v::uuid from t_x where k = 'f5460');
set local session_replication_role = origin;
insert into public.employees (id, employee_type, status, detachment_id, license_expiry_date) values (pg_temp.g(5461), 'guard', 'swap_day_off', pg_temp.dt(1), pg_temp.d(100));
insert into t_x values ('c5461', pg_temp.mksl(5461, 'swap_day_off')::text); select pg_temp.setst(5461, 'on_sick_leave');
select pg_temp.as_user('a8a8a8a8-0000-4000-8000-0000000000a1'); set local role authenticated;
insert into t_x values ('p13', pg_temp.cx((select v::uuid from t_x where k = 's5460'), 5460, 'on_vacation_leave')), ('l1_1', pg_temp.cx((select v::uuid from t_x where k = 'c5461'), 5461, 'swap_day_off'));
reset role;
insert into t_x values ('m5461', pg_temp.mksl(5461, 'swap_day_off')::text); select pg_temp.setst(5461, 'on_sick_leave');
select pg_temp.as_user('a8a8a8a8-0000-4000-8000-0000000000a1'); set local role authenticated;
insert into t_x values ('l1_2', pg_temp.cx((select v::uuid from t_x where k = 'm5461'), 5461, 'swap_day_off'));
reset role;
select is((select v from t_x where k = 'p13'), 'committed:on_duty@1', 'R13 P1-3: a movement filed AFTER the roster wrote the vacation (status-first) backs it: the cancel of a sick leave over it goes on duty');
select is((select v from t_x where k = 'l1_1') || '|' || (select v from t_x where k = 'l1_2'), 'committed:swap_day_off@1|committed:swap_day_off@1', 'R13 P1-7 L1: a guard inserted on a roster swap (no status row) has the swap restored by the first cancel, and by a second one over the swap the first wrote back (noted unbacked)');

-- 25. The note helper's ON CONFLICT merge (plan 5.13, limit o): two REAL single cancels of ONE guard land on the same status row (the newer entry is cancelled first, then the older one; the second is a no-op write of the same
--     status, so the first's row is still this transaction's latest)
--   Failure caught: the merge branch never ran (plpgsql is not checked at CREATE), kept the FIRST undo's reason or took the LAST one when the two disagreed (a later cancel then trusted a verdict one of the two undos did not make),
--     or dropped the source when both agreed.
--   5500: first decided (unbacked), second undecided (its entry has no stamped verdict: applied before the stamps) -> undecided. 5502: first undecided, second decided -> undecided. 5501: both unbacked -> unbacked.
select pg_temp.mkg(5500); select pg_temp.mkg(5501); select pg_temp.mkg(5502);
select pg_temp.setst(5500, 'on_vacation_leave'); select pg_temp.setst(5501, 'on_vacation_leave'); select pg_temp.setst(5502, 'on_vacation_leave');
insert into t_x values ('o1_5500', pg_temp.mksl(5500, 'on_vacation_leave')::text); insert into t_x values ('o2_5500', pg_temp.mksl(5500, 'on_vacation_leave')::text);
insert into t_x values ('o1_5501', pg_temp.mksl(5501, 'on_vacation_leave')::text); insert into t_x values ('o2_5501', pg_temp.mksl(5501, 'on_vacation_leave')::text);
insert into t_x values ('o1_5502', pg_temp.mksl(5502, 'on_vacation_leave')::text); insert into t_x values ('o2_5502', pg_temp.mksl(5502, 'on_vacation_leave')::text);
update public.guard_movement_audit set status_seq = null, leave_source = null where movement_id in ((select v::uuid from t_x where k = 'o1_5500'), (select v::uuid from t_x where k = 'o2_5502'));
select pg_temp.setst(5500, 'on_sick_leave'); select pg_temp.setst(5501, 'on_sick_leave'); select pg_temp.setst(5502, 'on_sick_leave');
select pg_temp.as_user('a8a8a8a8-0000-4000-8000-0000000000a1'); set local role authenticated;
insert into t_x values ('o_5500', pg_temp.cx((select v::uuid from t_x where k = 'o2_5500'), 5500, 'on_vacation_leave') || '|' || pg_temp.cxg((select v::uuid from t_x where k = 'o1_5500'), 5500, 'on_vacation_leave', 'on_vacation_leave'));
insert into t_x values ('o_5501', pg_temp.cx((select v::uuid from t_x where k = 'o2_5501'), 5501, 'on_vacation_leave') || '|' || pg_temp.cxg((select v::uuid from t_x where k = 'o1_5501'), 5501, 'on_vacation_leave', 'on_vacation_leave'));
insert into t_x values ('o_5502', pg_temp.cx((select v::uuid from t_x where k = 'o2_5502'), 5502, 'on_vacation_leave') || '|' || pg_temp.cxg((select v::uuid from t_x where k = 'o1_5502'), 5502, 'on_vacation_leave', 'on_vacation_leave'));
reset role;
select is((select string_agg(v, ',' order by k) from t_x where k in ('o_5500', 'o_5501', 'o_5502')), 'committed:on_vacation_leave@1|committed:on_vacation_leave@1,committed:on_vacation_leave@1|committed:on_vacation_leave@1,committed:on_vacation_leave@1|committed:on_vacation_leave@1', 'R13 merge: both cancels commit the vacation (the second is a no-op write of the same status) for all three guards');
select is((select string_agg(case n.guard_id when pg_temp.g(5500) then '5500' when pg_temp.g(5501) then '5501' else '5502' end || '=' || coalesce(n.source, 'NULL') || ':' || n.writer, ',' order by n.guard_id) from public.gm_leave_restore_note n where n.guard_id in (pg_temp.g(5500), pg_temp.g(5501), pg_temp.g(5502))), '5500=NULL:commit_transition,5501=unbacked:commit_transition,5502=NULL:commit_transition', 'R13 merge: two undos of one status row that disagree (either order) leave ONE note row undecided, two that agree keep their source');

-- 26. N2 (plan 5, case 5510) and its control (5511): the Assignment Order's OWN on-duty write is no return to duty; a later cron catch-up that materializes a day-off request AND returns the guard to duty in ONE transaction is
--   Failure caught: the exemption widened to any on-duty write that shares an apply's transaction time (the cancel then revived a roster vacation after a real return to duty), or narrowed so far that the order's own write counted
--   (the control: the vacation was ended by the order's own on-duty write).
--   5510: roster vacation (unbacked), Assignment Order AO (its own on-duty write r1), then the catch-up transaction: the day-off request D (a swap dated 3 days ago, so it holds nothing today) is materialized (writes the swap, r2) and the
--   guard returned to duty (r3), all with one transaction time; the order cancelled afterwards. 5511: the order and its own on-duty write only.
select pg_temp.mkg(5510); select pg_temp.setst(5510, 'on_vacation_leave'); insert into t_x values ('ao5510', pg_temp.mkao(5510, 'on_vacation_leave')::text); select pg_temp.setst(5510, 'on_duty', 2);
select pg_temp.mkdo(5510, 5510, 'swap_day_off', -3); select pg_temp.setst(5510, 'on_duty', 1);
select pg_temp.mkg(5511); select pg_temp.setst(5511, 'on_vacation_leave'); insert into t_x values ('ao5511', pg_temp.mkao(5511, 'on_vacation_leave')::text); select pg_temp.setst(5511, 'on_duty', 2);
select pg_temp.as_user('a8a8a8a8-0000-4000-8000-0000000000a1'); set local role authenticated;
insert into t_x values ('n2_a', pg_temp.cxs((select v::uuid from t_x where k = 'ao5510'), 5510, 'on_vacation_leave', 1)), ('n2_c', pg_temp.cxs((select v::uuid from t_x where k = 'ao5511'), 5511, 'on_vacation_leave', 1));
reset role;
select is((select string_agg(s.new_status, ',' order by s.id) from public.employees_status_audit s where s.employee_id = pg_temp.g(5510)) || '|' || (select string_agg(k || '=' || v, '|' order by k) from t_x where k in ('n2_a', 'n2_c')),
  'on_vacation_leave,on_duty,swap_day_off,on_duty|n2_a=committed:on_duty@1|n2_c=committed:on_vacation_leave@1', 'R13 N2: a catch-up that materializes a day-off request and returns the guard to duty in one transaction is a return (on duty); the order''s own on-duty write alone is not (the vacation)');

-- 27. N3, bulk undo (plan 5.8, case 5351): the holder is shortened by an editor AFTER the decision and BEFORE the note (a test-local trigger on the guard's status UPDATE, created and dropped inside this file)
--   Failure caught: the bulk undo's note re-read the holder after the write instead of carrying the decision it made: the guard got the vacation but the note said unbacked, and a later sick leave over that vacation, once it
--   had ended, restored the ended vacation.
select pg_temp.mkg(5351); select pg_temp.mkvl(5351, 5351, -1, 2); select pg_temp.setst(5351, 'swap_day_off');
insert into t_x values ('m5351', pg_temp.mksl(5351, 'swap_day_off')::text); select pg_temp.setst(5351, 'on_sick_leave');
create function pg_temp.n3b_shorten() returns trigger language plpgsql security definer as $f$
begin update public.guard_requests set start_date = pg_temp.d(-5), end_date = pg_temp.d(-3) where id = pg_temp.q(5351); return new; end $f$;
create trigger zz_n3b_shorten before update of status on public.employees for each row when (new.id = 'e8e8e8e8-0000-4000-8000-000000005351' and old.status = 'on_sick_leave' and new.status = 'on_vacation_leave') execute function pg_temp.n3b_shorten();
select pg_temp.as_user('a8a8a8a8-0000-4000-8000-0000000000a1'); set local role authenticated;
insert into t_x values ('n3b_1', pg_temp.bub((select v::uuid from t_x where k = 'm5351'), 5351));
reset role;
drop trigger zz_n3b_shorten on public.employees;
insert into t_x values ('m5351b', pg_temp.mksl(5351, 'on_vacation_leave')::text); select pg_temp.setst(5351, 'on_sick_leave');
select pg_temp.as_user('a8a8a8a8-0000-4000-8000-0000000000a1'); set local role authenticated;
insert into t_x values ('n3b_2', pg_temp.bub((select v::uuid from t_x where k = 'm5351b'), 5351));
reset role;
select is((select v from t_x where k = 'n3b_1') || '|' || (select v from t_x where k = 'n3b_2') || '|' || (select count(*) from public.gm_leave_restore_note n where n.guard_id = pg_temp.g(5351) and n.source = 'backed' and n.writer = 'bulk_undo' and n.leave = 'on_vacation_leave')::text, 'true::on_vacation_leave@1|true::on_duty@1|1', 'R13 N3 bulk: the holder shortened between the decision and the write: the guard got the vacation and the note says backed (the decision, not a re-read), so a later sick leave over that vacation, after it ended, goes on duty');

-- 28. The allow arms as an ORDINARY classified Deployment editor (a5: admin, hr + operations; not the super_admin a1) (plan 5.12)
--   Failure caught: the stamp or the note only worked for a super_admin session (a grant, an RLS read or the caller gate that a normal editor does not pass), so the editors who file and cancel every day would write no record.
--   5520: a sick leave filed through gm_file_movement over a roster vacation is stamped unbacked. 5521: a swap request undone through gm_revert_request_bound (the app's request undo since #2900 PR 4) while a vacation request holds writes the vacation and its note (backed, request_undo).
select pg_temp.mkg(5520); select pg_temp.setst(5520, 'on_vacation_leave');
select pg_temp.mkg(5521); select pg_temp.mkdo(5522, 5521, 'swap_day_off', 0); select pg_temp.mkvl(5523, 5521, -1, 2); select pg_temp.setst(5521, 'swap_day_off');
select pg_temp.as_user('a8a8a8a8-0000-4000-8000-0000000000a5'); set local role authenticated;
insert into t_x values ('ed_file', (public.gm_file_movement(jsonb_build_object('row', jsonb_build_object('guard_id', pg_temp.g(5520), 'movement_type', 'on_sick_leave',
  'detachment_id', 'd8d8d8d8-0000-4000-8000-000000000001', 'effective_date', pg_temp.d(0)), 'expected_status', 'on_vacation_leave'))) ->> 'status');
insert into t_x values ('ed_undo', (public.gm_revert_request_bound(pg_temp.q(5522), 'approved', jsonb_build_object('status', 'cancelled'), jsonb_build_object('reason', 'pgtap'), false, null,
  p_expected_movement_id => pg_temp.mvof(5522))) ->> 'status');
reset role;
select is((select v from t_x where k = 'ed_file') || ':' || pg_temp.gst(5520) || '|' || (select a.leave_source || ':' || (a.status_seq is not null)::text from public.guard_movement_audit a join public.guard_movement_reports m on m.id = a.movement_id where m.guard_id = pg_temp.g(5520) and m.movement_type = 'on_sick_leave' and a.op = 'insert'), 'committed:on_sick_leave@1|unbacked:true', 'R13 allow: an ordinary Deployment editor''s apply through gm_file_movement writes a stamped APPLY event (unbacked over a roster vacation)');
select is((select v from t_x where k = 'ed_undo') || ':' || pg_temp.gst(5521) || '|' || (select n.writer || ':' || n.source || ':' || n.leave from public.gm_leave_restore_note n where n.guard_id = pg_temp.g(5521)), 'restored:on_vacation_leave@1|request_undo:backed:on_vacation_leave', 'R13 allow: an ordinary Deployment editor''s wrapper undo writes the holder''s vacation and its note');

-- 29. P1-2 (5532), P1-6 (5530), P1-7 L2 (5531) (plan 5.5)
--   P1-2 Failure caught: the verdict was read when the movement is CANCELLED, so a same-status swap filed AFTER the sick leave (and cancelled since) counted as its backer: the cancel put the guard on duty over a roster swap nothing backed.
--   P1-6 Failure caught: a movement re-applied after an on-duty write (back to pending, the roster returns the guard to duty, applied again) was judged by its FIRST apply, so that on-duty write read as a return after it and the cancel
--     ended a vacation the re-apply was filed over.
--   P1-7 L2 Failure caught: a same-status filing that waited on the guard lock (its transaction began BEFORE the roster's vacation write, so its audit rows are stamped earlier, but it wrote after it) was compared by time, fell outside
--     the stint and did not back the vacation: the cancel restored a vacation that had been backed (and ended).
select pg_temp.mkg(5532); select pg_temp.setst(5532, 'swap_day_off'); insert into t_x values ('a5532', pg_temp.mksl(5532, 'swap_day_off')::text); select pg_temp.setst(5532, 'on_sick_leave');
insert into t_x values ('s2_5532', pg_temp.mkxe(5532, 'swap_day_off', 0)::text);
set local session_replication_role = replica;
update public.guard_movement_reports set review_status = 'cancelled' where id = (select v::uuid from t_x where k = 's2_5532');
set local session_replication_role = origin;
select pg_temp.mkg(5530); select pg_temp.setst(5530, 'on_vacation_leave'); insert into t_x values ('m5530', pg_temp.mksl(5530, 'on_vacation_leave')::text); select pg_temp.setst(5530, 'on_sick_leave');
update public.guard_movement_reports set applied_to_status = false where id = (select v::uuid from t_x where k = 'm5530');
select pg_temp.setst(5530, 'on_duty');
update public.guard_movement_reports set applied_to_status = true where id = (select v::uuid from t_x where k = 'm5530');
select pg_temp.setst(5530, 'on_sick_leave');
select pg_temp.mkg(5531); select pg_temp.setst(5531, 'on_vacation_leave'); insert into t_x values ('x5531', pg_temp.mkp(5531, 'on_vacation_leave', 'on_vacation_leave')::text);
update public.guard_movement_audit set changed_at = now() - interval '3 days' where movement_id = (select v::uuid from t_x where k = 'x5531');
update public.employees_status_audit set changed_at = now() - interval '1 day' where employee_id = pg_temp.g(5531) and new_status = 'on_vacation_leave';
insert into t_x values ('s5531', pg_temp.mksl(5531, 'on_vacation_leave')::text); select pg_temp.setst(5531, 'on_sick_leave');
-- R16-B2: the entry is cancelled AFTER the sick leave was filed over it (a cancelled entry backs nothing at filing time); the trigger-off write leaves no audit row
set local session_replication_role = replica;
update public.guard_movement_reports set review_status = 'cancelled' where id = (select v::uuid from t_x where k = 'x5531');
set local session_replication_role = origin;
select pg_temp.as_user('a8a8a8a8-0000-4000-8000-0000000000a1'); set local role authenticated;
insert into t_x values ('p12', pg_temp.cx((select v::uuid from t_x where k = 'a5532'), 5532, 'swap_day_off')), ('p16', pg_temp.cx((select v::uuid from t_x where k = 'm5530'), 5530, 'on_vacation_leave')), ('p17', pg_temp.cx((select v::uuid from t_x where k = 's5531'), 5531, 'on_vacation_leave'));
reset role;
select is((select v from t_x where k = 'p12'), 'committed:swap_day_off@1', 'R13 P1-2: a same-status swap filed after the sick leave is not in its verdict: the cancel puts the roster swap back');
select is((select v from t_x where k = 'p16'), 'committed:on_vacation_leave@1', 'R13 P1-6: a re-applied movement is judged by its latest apply: the on-duty write between the two applies is no return after it, the vacation is restored');
select is((select v from t_x where k = 'p17'), 'committed:on_duty@1', 'R13 P1-7 L2: a same-status filing that waited on the guard lock (stamped earlier, written after the roster''s vacation) backs it by write order: the cancel puts the guard on duty');

-- 30. R14-B1 (5440), R14-B2 (5441) (plan 5.6)
--   R14-B1 Failure caught: a standalone vacation entry over a roster vacation, cancelled through the real undo (it wrote no status row, so its cancel kept the vacation and wrote no note), still counted as a backer of the stint:
--     the next movement (sick leave) filed over that vacation was stamped backed and its cancel put the guard on duty instead of back on the roster vacation.
--   R14-B2 Failure caught: a manual return to duty written AFTER a swap entry's apply by a transaction that STARTED earlier (changed_at before the apply's, status-audit id after it) was missed by the entry's time comparison, so
--     the hand-restored swap read as backed by the expired entry and its sick leave's next-day cancel put the guard on duty instead of back on the hand-written swap.
select pg_temp.mkg(5440); select pg_temp.setst(5440, 'on_vacation_leave'); insert into t_x values ('e5440', pg_temp.mkp(5440, 'on_vacation_leave', 'on_vacation_leave')::text);
select pg_temp.as_user('a8a8a8a8-0000-4000-8000-0000000000a1'); set local role authenticated;
insert into t_x values ('r14b1_e', pg_temp.cxg((select v::uuid from t_x where k = 'e5440'), 5440, 'on_vacation_leave', 'on_vacation_leave'));
reset role;
-- R15-B1: guard_movement_audit.id is a random uuid, so force the worst case: the cancel's audit row sorts BELOW the entry's apply row (a comparison of the ids would miss the cancel on half the draws)
update public.guard_movement_audit set id = 'ffffffff-ffff-4fff-8fff-ffffffffffff' where movement_id = (select v::uuid from t_x where k = 'e5440') and op = 'insert';
update public.guard_movement_audit set id = '00000000-0000-4000-8000-000000000001' where movement_id = (select v::uuid from t_x where k = 'e5440') and op = 'update' and new_row->>'review_status' = 'cancelled';
insert into t_x values ('s5440', pg_temp.mksl(5440, 'on_vacation_leave')::text); select pg_temp.setst(5440, 'on_sick_leave');
select pg_temp.as_user('a8a8a8a8-0000-4000-8000-0000000000a1'); set local role authenticated;
insert into t_x values ('r14b1_s', pg_temp.cx((select v::uuid from t_x where k = 's5440'), 5440, 'on_vacation_leave'));
reset role;
select pg_temp.mkg(5441); insert into t_x values ('e5441', pg_temp.mkxe(5441, 'swap_day_off', 0)::text); select pg_temp.setst(5441, 'swap_day_off');
select pg_temp.setst(5441, 'on_duty');
update public.employees_status_audit set changed_at = now() - interval '1 hour' where employee_id = pg_temp.g(5441) and new_status = 'on_duty';
select pg_temp.setst(5441, 'swap_day_off');
insert into t_x values ('s5441', pg_temp.mksl(5441, 'swap_day_off')::text); select pg_temp.setst(5441, 'on_sick_leave');
set local session_replication_role = replica;
update public.guard_movement_reports set effective_date = pg_temp.d(-1), expected_return = pg_temp.d(-1) where id = (select v::uuid from t_x where k = 'e5441');
set local session_replication_role = origin;
select pg_temp.as_user('a8a8a8a8-0000-4000-8000-0000000000a1'); set local role authenticated;
insert into t_x values ('r14b2_s', pg_temp.cx((select v::uuid from t_x where k = 's5441'), 5441, 'swap_day_off'));
reset role;
select is((select v from t_x where k = 'r14b1_e') || '|' || (select v from t_x where k = 'r14b1_s'), 'committed:on_vacation_leave@1|committed:on_vacation_leave@1', 'R14-B1: a standalone vacation entry cancelled through the real undo (its cancel kept the roster vacation) does not back it: the sick leave filed afterwards and cancelled puts the guard back on the vacation');
select is((select v from t_x where k = 'r14b2_s'), 'committed:swap_day_off@1', 'R14-B2: a manual return to duty written after the swap entry''s apply by an earlier-started transaction ends that entry (write order, not time): the hand-restored swap is not backed, so the next-day cancel puts it back');

-- 30 (continued). R15-B1 (5440, above), R15-B2 (5450)
--   R15-B1 Failure caught: the R14-B1 cancel test passed or failed by the draw of two random audit uuids (the revert was found with `r.id > x.id`), so a cancelled standalone entry could still back a stint on half the draws and the guard
--     lost the roster vacation: the fixture above now forces the cancel row's id below the apply row's id; the revert is read by applied_seq (write order).
--   R15-B2 Failure caught: a standalone vacation entry applied, un-applied, a roster on-duty write, then re-applied by a transaction that STARTED earlier (re-apply row changed_at below the first apply's, higher applied_seq) was judged by its
--     FIRST apply (latest by changed_at), so the on-duty write read as a return to duty after it and the sick leave's cancel put the guard on duty over the still-applied vacation entry.
select pg_temp.mkg(5450); select pg_temp.setst(5450, 'on_vacation_leave'); insert into t_x values ('e5450', pg_temp.mkp(5450, 'on_vacation_leave', 'on_vacation_leave')::text);
update public.guard_movement_reports set applied_to_status = false where id = (select v::uuid from t_x where k = 'e5450');
select pg_temp.setst(5450, 'on_duty');
update public.guard_movement_reports set applied_to_status = true where id = (select v::uuid from t_x where k = 'e5450');
select pg_temp.setst(5450, 'on_vacation_leave');
update public.guard_movement_audit set changed_at = now() - interval '3 days' where movement_id = (select v::uuid from t_x where k = 'e5450') and op = 'insert';
update public.guard_movement_audit set changed_at = now() - interval '4 days' where movement_id = (select v::uuid from t_x where k = 'e5450') and op = 'update' and old_row->>'applied_to_status' = 'false' and new_row->>'applied_to_status' = 'true';
update public.employees_status_audit set changed_at = now() - interval '1 hour' where employee_id = pg_temp.g(5450) and new_status = 'on_duty';
insert into t_x values ('s5450', pg_temp.mksl(5450, 'on_vacation_leave')::text); select pg_temp.setst(5450, 'on_sick_leave');
select pg_temp.as_user('a8a8a8a8-0000-4000-8000-0000000000a1'); set local role authenticated;
insert into t_x values ('r15b2_s', pg_temp.cx((select v::uuid from t_x where k = 's5450'), 5450, 'on_vacation_leave'));
reset role;
select is((select v from t_x where k = 'r15b2_s'), 'committed:on_vacation_leave@1', 'R15-B2: a re-applied standalone vacation entry is judged by its latest apply in applied_seq order (not changed_at): the on-duty write before the re-apply is no return after it, so the sick leave''s cancel puts the guard back on the entry''s vacation');

-- 31. R16-B1 (5470), R16-B2 (5480), R16-F1 (5490)
--   R16-B1 Failure caught: the request holder's switch-off lookup read an entry's type by its latest apply row in changed_at order while the standalone-entry lookup read it in applied_seq order: an entry applied as a vacation, un-applied and re-applied
--     as a one-day swap by a transaction that STARTED earlier was a vacation to the first and an expired swap to the second, so the entry switched the approved vacation request off and then held nothing itself: the sick leave's cancel put the guard on duty.
--   R16-B2 Failure caught: a standalone swap entry cancelled and then revived as the SAME application (applied_to_status and applied_seq kept, no new apply event) still counted as reverted because of its old cancel row, so a sick leave filed over the
--     expired swap was stamped unbacked and its cancel restored the expired day off instead of putting the guard on duty.
--   R16-F1 Failure caught: gm_transfer_undo_keeps_store read an entry's type by changed_at order: an entry applied as an Assignment Order, un-applied, retyped and re-applied as sick leave by an earlier-started transaction was still an order to it, so the transfer undo kept the store.
select pg_temp.mkg(5470); select pg_temp.mkvl(5470, 5470, -1, 2); insert into t_x values ('e5470', pg_temp.mkp(5470, 'on_vacation_leave', 'on_vacation_leave')::text);
update public.guard_movement_reports set applied_to_status = false where id = (select v::uuid from t_x where k = 'e5470');
update public.guard_movement_reports set movement_type = 'swap_day_off', applied_to_status = true where id = (select v::uuid from t_x where k = 'e5470');
update public.guard_movement_audit set changed_at = now() - interval '3 days' where movement_id = (select v::uuid from t_x where k = 'e5470') and op = 'insert';
update public.guard_movement_audit set changed_at = now() - interval '4 days' where movement_id = (select v::uuid from t_x where k = 'e5470') and op = 'update' and old_row->>'applied_to_status' = 'false' and new_row->>'applied_to_status' = 'true';
select pg_temp.setst(5470, 'swap_day_off');
insert into t_x values ('s5470', pg_temp.mksl(5470, 'swap_day_off')::text); select pg_temp.setst(5470, 'on_sick_leave');
set local session_replication_role = replica;
update public.guard_movement_reports set effective_date = pg_temp.d(-1), expected_return = pg_temp.d(-1) where id = (select v::uuid from t_x where k = 'e5470');
set local session_replication_role = origin;
select pg_temp.as_user('a8a8a8a8-0000-4000-8000-0000000000a1'); set local role authenticated;
insert into t_x values ('r16b1_s', pg_temp.cx((select v::uuid from t_x where k = 's5470'), 5470, 'swap_day_off'));
reset role;
select pg_temp.mkg(5480); select pg_temp.setst(5480, 'swap_day_off'); insert into t_x values ('e5480', pg_temp.mkp(5480, 'swap_day_off', 'swap_day_off')::text);
select pg_temp.as_user('a8a8a8a8-0000-4000-8000-0000000000a1'); set local role authenticated;
insert into t_x values ('r16b2_e', pg_temp.cxg((select v::uuid from t_x where k = 'e5480'), 5480, 'swap_day_off', 'swap_day_off'));
reset role;
update public.guard_movement_reports set review_status = 'acknowledged' where id = (select v::uuid from t_x where k = 'e5480');
set local session_replication_role = replica;
update public.guard_movement_reports set effective_date = pg_temp.d(-1), expected_return = pg_temp.d(-1) where id = (select v::uuid from t_x where k = 'e5480');
set local session_replication_role = origin;
insert into t_x values ('s5480', pg_temp.mksl(5480, 'swap_day_off')::text); select pg_temp.setst(5480, 'on_sick_leave');
select pg_temp.as_user('a8a8a8a8-0000-4000-8000-0000000000a1'); set local role authenticated;
insert into t_x values ('r16b2_s', pg_temp.cx((select v::uuid from t_x where k = 's5480'), 5480, 'swap_day_off'));
reset role;
select pg_temp.mkg(5490); select pg_temp.mktr(5490, 5490, 1, 2); insert into t_x values ('e5490', pg_temp.mkxe(5490, 'assignment_order', 0, 2)::text);
update public.guard_movement_reports set applied_to_status = false where id = (select v::uuid from t_x where k = 'e5490');
update public.guard_movement_reports set movement_type = 'on_sick_leave', applied_to_status = true where id = (select v::uuid from t_x where k = 'e5490');
update public.guard_movement_audit set changed_at = now() - interval '3 days' where movement_id = (select v::uuid from t_x where k = 'e5490') and op = 'insert';
update public.guard_movement_audit set changed_at = now() - interval '4 days' where movement_id = (select v::uuid from t_x where k = 'e5490') and op = 'update' and old_row->>'applied_to_status' = 'false' and new_row->>'applied_to_status' = 'true';
select is((select v from t_x where k = 'r16b1_s'), 'committed:on_vacation_leave@1', 'R16-B1: an entry re-applied as a swap by an earlier-started transaction is judged by its latest apply (applied_seq order) in the request holder lookup too: once the swap has ended the approved vacation request holds the guard again');
select is((select leave_source from public.guard_movement_audit where movement_id = (select v::uuid from t_x where k = 's5480') and op = 'insert') || '|' || (select v from t_x where k = 'r16b2_s'), 'backed|committed:on_duty@1',
  'R16-B2: a standalone swap entry cancelled and revived as the same application backs the sick leave filed over it (stamped backed), so after the swap ends its cancel puts the guard on duty');
select is(public.gm_transfer_undo_keeps_store(pg_temp.g(5490), pg_temp.q(5490)), false, 'R16-F1: an entry re-applied as sick leave by an earlier-started transaction is judged by its latest apply (applied_seq order): it is no Assignment Order, the transfer undo keeps no store');

-- 32. R19-B1 (5900)
--   R19-B1 Failure caught: gm_dayoff_restore_target's W3 arm (and its switch-off copies) read a standalone entry's CURRENT type: an acknowledged vacation entry retyped to sick leave with no re-apply (gm_edit_movement allows it; the guard never
--     moved) no longer matched the guard's on_vacation_leave status, so a completed swap request's undo found no holder and wrote on_duty over the vacation the entry still holds. The entry is judged by the type it was APPLIED as.
select pg_temp.mkg(5900); select pg_temp.mkdo(5900, 5900, 'swap_day_off', -3); select pg_temp.setst(5900, 'on_duty'); select pg_temp.mkxe(5900, 'on_vacation_leave'); select pg_temp.setst(5900, 'on_vacation_leave');
update public.guard_movement_reports set movement_type = 'on_sick_leave' where guard_id = pg_temp.g(5900) and movement_type = 'on_vacation_leave';
select pg_temp.as_user('a8a8a8a8-0000-4000-8000-0000000000a1'); set local role authenticated;
insert into t_x values ('r19b1', pg_temp.out(5900, 5900, 'cancelled'));
reset role;
select is((select v from t_x where k = 'r19b1'), 'restored:on_vacation_leave@1:cancelled', 'R19-B1: a standalone vacation entry retyped to sick leave with no re-apply still holds the vacation it applied: the completed swap request''s undo keeps the guard on vacation, not on duty');

-- 33. R20-B1 (5901)
--   R20-B1 Failure caught: the applied-type lookup broke a tie between two LEGACY apply rows (no applied_seq, written in one transaction, so the same changed_at) by the random audit id: a report applied as sick leave, sent back and
--     re-applied as vacation in one transaction, with the sick row's id the larger, read as sick leave, so the vacation holder was missed and a completed swap request's undo wrote on_duty although the report and the guard say vacation.
--     The tie now prefers the apply row whose type is the report's current type.
select pg_temp.mkg(5901); select pg_temp.mkdo(5901, 5901, 'swap_day_off', -3); select pg_temp.setst(5901, 'on_duty'); select pg_temp.mkxe(5901, 'on_vacation_leave'); select pg_temp.setst(5901, 'on_vacation_leave');
delete from public.guard_movement_audit where movement_id = (select id from public.guard_movement_reports where guard_id = pg_temp.g(5901) and movement_type = 'on_vacation_leave');
insert into public.guard_movement_audit (id, movement_id, op, changed_at, old_row, new_row)
select v.id::uuid, m.id, 'update', now() - interval '1 hour', '{"applied_to_status": "false"}'::jsonb, jsonb_build_object('applied_to_status', 'true', 'movement_type', v.mt)
from public.guard_movement_reports m, (values ('ffffffff-0000-4000-8000-000000005901', 'on_sick_leave'), ('00000000-0000-4000-8000-000000005901', 'on_vacation_leave')) v(id, mt)
where m.guard_id = pg_temp.g(5901) and m.movement_type = 'on_vacation_leave';
select pg_temp.as_user('a8a8a8a8-0000-4000-8000-0000000000a1'); set local role authenticated;
insert into t_x values ('r20b1', pg_temp.out(5901, 5901, 'cancelled'));
reset role;
select is((select v from t_x where k = 'r20b1'), 'restored:on_vacation_leave@1:cancelled', 'R20-B1: two legacy apply rows (no applied_seq, one changed_at) tie on the report''s current type, not on the random id: the vacation entry still holds and the completed swap request''s undo keeps the guard on vacation, not on duty');

-- 34. R21-B1 (5902)
--   R21-B1 Failure caught: the R20-B1 tie between two legacy apply rows preferred the apply row matching the report's CURRENT type, but a retype with no re-apply (the R19-B1 path) changes that type without moving the guard: tied rows (sick leave
--     with the larger id, vacation applied last) plus a later retype to sick leave picked the older sick row, so the vacation holder was missed and the swap request's undo wrote on_duty. The tie now prefers the type the report had when the tied transaction ended.
select pg_temp.mkg(5902); select pg_temp.mkdo(5902, 5902, 'swap_day_off', -3); select pg_temp.setst(5902, 'on_duty'); select pg_temp.mkxe(5902, 'on_vacation_leave'); select pg_temp.setst(5902, 'on_vacation_leave');
delete from public.guard_movement_audit where movement_id = (select id from public.guard_movement_reports where guard_id = pg_temp.g(5902) and movement_type = 'on_vacation_leave');
insert into public.guard_movement_audit (id, movement_id, op, changed_at, old_row, new_row)
select v.id::uuid, m.id, 'update', now() - interval '1 hour', '{"applied_to_status": "false"}'::jsonb, jsonb_build_object('applied_to_status', 'true', 'movement_type', v.mt)
from public.guard_movement_reports m, (values ('ffffffff-0000-4000-8000-000000005902', 'on_sick_leave'), ('00000000-0000-4000-8000-000000005902', 'on_vacation_leave')) v(id, mt)
where m.guard_id = pg_temp.g(5902) and m.movement_type = 'on_vacation_leave';
update public.guard_movement_reports set movement_type = 'on_sick_leave' where guard_id = pg_temp.g(5902) and movement_type = 'on_vacation_leave';
select pg_temp.as_user('a8a8a8a8-0000-4000-8000-0000000000a1'); set local role authenticated;
insert into t_x values ('r21b1', pg_temp.out(5902, 5902, 'cancelled'));
reset role;
select is((select v from t_x where k = 'r21b1'), 'restored:on_vacation_leave@1:cancelled', 'R21-B1: two tied legacy apply rows followed by a retype to sick leave with no re-apply: the tie follows the type the report had when the tied transaction ended, so the vacation still holds and the completed swap request''s undo keeps the guard on vacation, not on duty');

-- 35. R22-B1 (5903)
--   R22-B1 Failure caught: the R21-B1 tie read the old_row type of the earliest LATER audit row (ordered by its random id), but two edits of one transaction share changed_at, so a retype to sick leave and back to vacation
--     (no re-apply) whose second edit has the smaller id made the tie pick the older sick-leave apply row: the vacation holder was missed and the swap request's undo wrote on_duty. A tie now resolves toward the guard's CURRENT
--     status, so it can only keep the status the guard already has.
select pg_temp.mkg(5903); select pg_temp.mkdo(5903, 5903, 'swap_day_off', -3); select pg_temp.setst(5903, 'on_duty'); select pg_temp.mkxe(5903, 'on_vacation_leave'); select pg_temp.setst(5903, 'on_vacation_leave');
delete from public.guard_movement_audit where movement_id = (select id from public.guard_movement_reports where guard_id = pg_temp.g(5903) and movement_type = 'on_vacation_leave');
insert into public.guard_movement_audit (id, movement_id, op, changed_at, old_row, new_row)
select v.id::uuid, m.id, 'update', now() - interval '1 hour', '{"applied_to_status": "false"}'::jsonb, jsonb_build_object('applied_to_status', 'true', 'movement_type', v.mt)
from public.guard_movement_reports m, (values ('ffffffff-0000-4000-8000-000000005903', 'on_sick_leave'), ('00000000-0000-4000-8000-000000005903', 'on_vacation_leave')) v(id, mt)
where m.guard_id = pg_temp.g(5903) and m.movement_type = 'on_vacation_leave';
insert into public.guard_movement_audit (id, movement_id, op, changed_at, old_row, new_row)
select v.id::uuid, m.id, 'update', now() - interval '30 minutes', jsonb_build_object('applied_to_status', 'true', 'movement_type', v.o), jsonb_build_object('applied_to_status', 'true', 'movement_type', v.n)
from public.guard_movement_reports m, (values ('eeeeeeee-0000-4000-8000-000000005903', 'on_vacation_leave', 'on_sick_leave'), ('11111111-0000-4000-8000-000000005903', 'on_sick_leave', 'on_vacation_leave')) v(id, o, n)
where m.guard_id = pg_temp.g(5903) and m.movement_type = 'on_vacation_leave';
select pg_temp.as_user('a8a8a8a8-0000-4000-8000-0000000000a1'); set local role authenticated;
insert into t_x values ('r22b1', pg_temp.out(5903, 5903, 'cancelled'));
reset role;
select is((select v from t_x where k = 'r22b1'), 'restored:on_vacation_leave@1:cancelled', 'R22-B1: two tied legacy apply rows, then a retype to sick leave and back to vacation in one later transaction (the second edit with the smaller audit id) and no re-apply: the tie resolves toward the guard''s current status, so the vacation still holds and the completed swap request''s undo keeps the guard on vacation, not on duty');


-- 36. R23-B2 (5904)
--   R23-B2 Failure caught: the tie term compared the movement type itself with the guard's status, but an Assignment Order writes on_duty, so neither tied row (sick leave with the smaller id, Assignment Order applied last) matched
--     a guard on duty at C and the tie fell to the smaller id: the later Assignment Order was missed and a transfer undone after it sent the guard back to home store A. The type is now mapped to the status it writes first.
select pg_temp.mkg(5904); select pg_temp.mktr(5904, 5904, 1, 2); select pg_temp.mkxe(5904, 'assignment_order', 0, 3); select pg_temp.setst(5904, 'on_duty', 3);
delete from public.guard_movement_audit where movement_id = (select id from public.guard_movement_reports where guard_id = pg_temp.g(5904) and movement_type = 'assignment_order' and id <> pg_temp.mvof(5904));
insert into public.guard_movement_audit (id, movement_id, op, changed_at, old_row, new_row)
select v.id::uuid, m.id, 'update', now() - interval '1 hour', '{"applied_to_status": "false"}'::jsonb, jsonb_build_object('applied_to_status', 'true', 'movement_type', v.mt)
from public.guard_movement_reports m, (values ('00000000-0000-4000-8000-000000005904', 'on_sick_leave'), ('ffffffff-0000-4000-8000-000000005904', 'assignment_order')) v(id, mt)
where m.guard_id = pg_temp.g(5904) and m.movement_type = 'assignment_order' and m.id <> pg_temp.mvof(5904);
select pg_temp.as_user('a8a8a8a8-0000-4000-8000-0000000000a1'); set local role authenticated;
insert into t_x values ('r23b2', pg_temp.out(5904, 5904, 'cancelled'));
reset role;
select is((select v from t_x where k = 'r23b2'), 'restored:on_duty@3:cancelled', 'R23-B2: two tied legacy apply rows (sick leave with the smaller id, Assignment Order to C applied last) on a guard on duty at C: the tie maps the type to the status it writes, so the Assignment Order still holds the store and the transfer''s undo keeps C, not home A');


-- 37. #3315 request status lockdown (migration 20270204100000_request_status_lockdown.sql)
--   Failure caught (step 1): a Deployment editor's raw UPDATE of status approved -> pending | cancelled (a restricted admin's approved -> pending too) on a request whose movement is still in force commits with NO restore: the swap /
--     leave stays applied and the guard is never put back. Failure caught (step 3): the now-unapproved linked request is then deleted (the delete guard only looked at status 'approved'), and the posting proof and audit rows cascade away.
--   The real undo / cancel (gm_revert_request_bound, DEFINER, owner role) must keep working: it is the only way out. Unlinked requests, and requests whose movement is not in force, are not judged.
create function pg_temp.mku(p_rq int, p_gd int) returns void language plpgsql as $f$
begin   -- an approved vacation request with NO movement link (the shape the app's status-only undo still handles)
  insert into public.guard_requests (id, request_type, status, subject_guard_id, filing_supervisor_id, detachment_id, start_date, end_date, date_submitted, approved_by, approved_at)
  values (pg_temp.q(p_rq), 'vacation_leave', 'approved', pg_temp.g(p_gd), 'a8a8a8a8-0000-4000-8000-0000000000a3', 'd8d8d8d8-0000-4000-8000-000000000001', pg_temp.d(40), pg_temp.d(41), pg_temp.d(37),
          'a8a8a8a8-0000-4000-8000-0000000000a1', now());
end $f$;
create function pg_temp.sl(p_rq int) returns text language sql as $f$
  select r.status || ':' || (r.materialized_movement_id is not null)::text from public.guard_requests r where r.id = pg_temp.q(p_rq) $f$;
select pg_temp.setcl('');
-- 6000 / 6001: approved + linked + in force, edited raw by the editor; 6002: the same raw edit by the restricted admin; 6003 / 6004: linked requests that are no longer approved (built by the owner), deleted by the editor
-- 6005 / 6006: the real undo and cancel by the editor; 6007 / 6008: UNLINKED approved, editor and restricted admin; 6009: linked, movement cancelled; 6010: linked, movement never applied
select pg_temp.mk(6000, 'on_duty', pg_temp.d(100)); select pg_temp.mkdo(6000, 6000, 'swap_day_off', 0);
select pg_temp.mk(6001, 'on_duty', pg_temp.d(100)); select pg_temp.mkdo(6001, 6001, 'swap_day_off', 0);
select pg_temp.mk(6002, 'on_duty', pg_temp.d(100)); select pg_temp.mkdo(6002, 6002, 'swap_day_off', 0);
select pg_temp.mk(6003, 'on_duty', pg_temp.d(100)); select pg_temp.mkdo(6003, 6003, 'swap_day_off', 0);
select pg_temp.mk(6004, 'on_duty', pg_temp.d(100)); select pg_temp.mkdo(6004, 6004, 'swap_day_off', 0);
select pg_temp.mk(6005, 'on_duty', pg_temp.d(100)); select pg_temp.mkdo(6005, 6005, 'swap_day_off', 0);
select pg_temp.mk(6006, 'on_duty', pg_temp.d(100)); select pg_temp.mkdo(6006, 6006, 'swap_day_off', 0);
select pg_temp.mk(6007, 'on_duty', pg_temp.d(100)); select pg_temp.mku(6007, 6007);
select pg_temp.mk(6008, 'on_duty', pg_temp.d(100)); select pg_temp.mku(6008, 6008);
select pg_temp.mk(6009, 'on_duty', pg_temp.d(100)); select pg_temp.mkdo(6009, 6009, 'swap_day_off', 0);
select pg_temp.mk(6010, 'on_duty', pg_temp.d(100)); select pg_temp.mkdo(6010, 6010, 'swap_day_off', 0);
-- the shapes the migration refuses to produce but an older raw write left behind: a linked pending and a linked cancelled request (the owner writes them; no live row has this shape)
update public.guard_requests set status = 'pending', approved_at = null, approved_by = null where id = pg_temp.q(6003);
update public.guard_requests set status = 'cancelled', cancelled_at = now() where id = pg_temp.q(6004);
set local session_replication_role = replica;
update public.guard_movement_reports set review_status = 'cancelled' where id = pg_temp.mvof(6009);
update public.guard_movement_reports set applied_to_status = false where id = pg_temp.mvof(6010);
set local session_replication_role = origin;
-- R1-B2 (same trigger, widened): the request's home store, guard and type are what the undo restores to (gm_revert_request_bound reads them from the request), so an editor's raw edit of them on a request whose movement is in force
-- steered where the guard (and a kept loan's return store) landed. Failure caught: the editor edits the approved, linked transfer's home store A -> D3 and undoes: the guard goes to D3 and the loan later returns there.
-- (transfers: a closed swap / consecutive day-off already freezes these columns for every session, filer_write_guard)
-- 6011: approved transfer D1 -> D2, in force (store edit refused); 6012: the same (guard edit refused); 6013: UNLINKED approved; 6014: linked, its movement cancelled (not in force: both edits allowed)
select pg_temp.mk(6011, 'on_duty', pg_temp.d(100)); select pg_temp.mktr(6011, 6011, 1, 2);
select pg_temp.mk(6012, 'on_duty', pg_temp.d(100)); select pg_temp.mktr(6012, 6012, 1, 2);
select pg_temp.mk(6013, 'on_duty', pg_temp.d(100)); select pg_temp.mku(6013, 6013);
select pg_temp.mk(6014, 'on_duty', pg_temp.d(100)); select pg_temp.mktr(6014, 6014, 1, 2);
set local session_replication_role = replica;
update public.guard_movement_reports set review_status = 'cancelled' where id = pg_temp.mvof(6014);
set local session_replication_role = origin;
select pg_temp.as_user('a8a8a8a8-0000-4000-8000-0000000000a1'); set local role authenticated;
insert into t_x values ('s32a', pg_temp.try_dml_msg(format('update public.guard_requests set detachment_id = %L where id = %L', pg_temp.dt(3), pg_temp.q(6011))));
insert into t_x values ('s32b', pg_temp.try_dml_msg(format('update public.guard_requests set subject_guard_id = %L where id = %L', pg_temp.g(6000), pg_temp.q(6012))));
insert into t_x values ('s32c', pg_temp.try_dml_msg(format('update public.guard_requests set detachment_id = %L where id = %L', pg_temp.dt(3), pg_temp.q(6013))));
insert into t_x values ('s32d', pg_temp.try_dml_msg(format('update public.guard_requests set detachment_id = %L where id = %L', pg_temp.dt(3), pg_temp.q(6014))));
insert into t_x values ('s31a', pg_temp.try_dml_msg(format('update public.guard_requests set status = %L where id = %L', 'pending', pg_temp.q(6000))));
insert into t_x values ('s31b', pg_temp.try_dml_msg(format('update public.guard_requests set status = %L, cancelled_at = now() where id = %L', 'cancelled', pg_temp.q(6001))));
insert into t_x values ('s31d', pg_temp.try_dml_msg(format('delete from public.guard_requests where id = %L', pg_temp.q(6003))));
insert into t_x values ('s31e', pg_temp.try_dml_msg(format('delete from public.guard_requests where id = %L', pg_temp.q(6004))));
insert into t_x values ('s31f', (pg_temp.rv(6005, 6005, 'pending'))->>'status');
insert into t_x values ('s31g', (pg_temp.rv(6006, 6006, 'cancelled'))->>'status');
insert into t_x values ('s31h', pg_temp.try_dml_msg(format('update public.guard_requests set status = %L where id = %L', 'pending', pg_temp.q(6007))));
insert into t_x values ('s31j', pg_temp.try_dml_msg(format('update public.guard_requests set status = %L where id = %L', 'pending', pg_temp.q(6009))));
insert into t_x values ('s31k', pg_temp.try_dml_msg(format('delete from public.guard_requests where id = %L', pg_temp.q(6009))));
insert into t_x values ('s31l', pg_temp.try_dml_msg(format('update public.guard_requests set status = %L where id = %L', 'cancelled', pg_temp.q(6010))));
reset role;
select pg_temp.as_user('a8a8a8a8-0000-4000-8000-0000000000a2'); set local role authenticated;
insert into t_x values ('s31c', pg_temp.try_dml_msg(format('update public.guard_requests set status = %L, approved_at = null, approved_by = null where id = %L', 'pending', pg_temp.q(6002))));
insert into t_x values ('s31i', pg_temp.try_dml_msg(format('update public.guard_requests set status = %L, approved_at = null, approved_by = null where id = %L', 'pending', pg_temp.q(6008))));
reset role;
select pg_temp.setcl('');
select is((select v from t_x where k = 's31a') || '|' || pg_temp.sl(6000), '42501|guard request: an approved request whose movement is in force cannot be moved off approved directly; use Cancel / Undo approval|approved:true',
  '#3315 deny: an editor''s raw status approved -> pending on a request whose movement is in force is refused 42501 and the request stays approved and linked');
select is((select v from t_x where k = 's31b') || '|' || pg_temp.sl(6001), '42501|guard request: an approved request whose movement is in force cannot be moved off approved directly; use Cancel / Undo approval|approved:true',
  '#3315 deny: the same raw status approved -> cancelled is refused too');
select is((select v from t_x where k = 's31c') || '|' || pg_temp.sl(6002), '42501|guard request: an approved request whose movement is in force cannot be moved off approved directly; use Cancel / Undo approval|approved:true',
  '#3315 deny: a Deployment-restricted admin''s raw approved -> pending on a linked in-force request is refused 42501 (it used to commit and drop the posting proof)');
select is(left((select v from t_x where k = 's31d'), 6) || '|' || (select count(*)::int from public.guard_requests where id = pg_temp.q(6003)), '42501||1',
  '#3315 deny: an editor cannot delete a linked PENDING request whose movement is in force (the delete guard used to look only at approved ones)');
select is(left((select v from t_x where k = 's31e'), 6) || '|' || (select count(*)::int from public.guard_requests where id = pg_temp.q(6004)), '42501||1',
  '#3315 deny: nor a linked CANCELLED request whose movement is in force');
select is((select v from t_x where k = 's31f') || '|' || (select r.status from public.guard_requests r where r.id = pg_temp.q(6005)), 'restored|pending',
  '#3315 allow: the real undo (gm_revert_request_bound, owner role) still moves a linked in-force request to pending and restores the guard');
select is((select v from t_x where k = 's31g') || '|' || (select r.status from public.guard_requests r where r.id = pg_temp.q(6006)), 'restored|cancelled',
  '#3315 allow: the real cancel still moves a linked in-force request to cancelled and restores the guard');
select is((select v from t_x where k = 's31h') || '|' || pg_temp.sl(6007), 'ok:1|pending:false', '#3315 allow: an editor''s status-only undo of an UNLINKED approved request still works');
select is((select v from t_x where k = 's31i') || '|' || pg_temp.sl(6008), 'ok:1|pending:false', '#3315 allow: a restricted admin''s status-only undo of an UNLINKED approved request still works');
select is((select v from t_x where k = 's31j') || '|' || (select v from t_x where k = 's31k') || '|' || (select count(*)::int from public.guard_requests where id = pg_temp.q(6009)), 'ok:1|ok:1|0',
  '#3315 allow: a linked request whose movement is cancelled can change status and be deleted (not in force: nothing to restore)');
select is((select v from t_x where k = 's31l') || '|' || pg_temp.sl(6010), 'ok:1|cancelled:true', '#3315 allow: a linked request whose movement was never applied can change status');
select is((select v from t_x where k = 's32a') || '|' || (select right(r.detachment_id::text, 1) from public.guard_requests r where r.id = pg_temp.q(6011)),
  '42501|guard request: undo the approval before changing the store, guard or type of a request whose movement is in force|1',
  '#3315 R1-B2 deny: an editor''s raw edit of the home store of an approved linked transfer whose movement is in force is refused 42501 and the store stays');
select is((select v from t_x where k = 's32b') || '|' || (select (r.subject_guard_id = pg_temp.g(6012))::text from public.guard_requests r where r.id = pg_temp.q(6012)),
  '42501|guard request: undo the approval before changing the store, guard or type of a request whose movement is in force|true',
  '#3315 R1-B2 deny: the same for the guard of the request');
select is((select v from t_x where k = 's32c') || '|' || (select v from t_x where k = 's32d'), 'ok:1|ok:1',
  '#3315 R1-B2 allow: the store of an UNLINKED approved request, and of a linked one whose movement is cancelled, stays editable');

-- 38. #3402 (migration 20270207100000_undo_nested_duty_restore_not_a_return.sql): an undo of a movement filed over an Assignment Order's on-duty state is no return to duty for the order
--   Failure caught: roster vacation V, order X (its own on-duty write), sick leave M2 filed over X (stored prior on_duty), M2 cancelled (an on-duty write that is no apply's own), X cancelled: the cancel of M2 counted as the
--   guard's return to duty and X's cancel wrote on duty over the roster vacation. Every case asserts the persisted status through the public entries (gm_revert_movement, bulk_undo_guard_movement_rows, gm_revert_request_bound, revert_awol_unverified).
--   7001 BUG-1 (single cancel), 7002 BUG-2 (nested sick leaves), 7003 / 7004 BUG-3 (bulk undo, both input orders), 7005 / 7006 BUG-4 (request undo; 7006: a foreign key keeps the movement), 7007 BUG-4 (AWOL revert)
select pg_temp.setcl('');
create function pg_temp.gfm(p_gd int, p_type text, p_store int, p_off int, p_exp text) returns jsonb language plpgsql as $f$
begin
  return public.gm_file_movement(jsonb_build_object('row', jsonb_build_object('guard_id', pg_temp.g(p_gd), 'movement_type', p_type, 'detachment_id', pg_temp.dt(p_store), 'effective_date', pg_temp.d(p_off)), 'expected_status', p_exp));
exception when others then return jsonb_build_object('err', sqlstate, 'msg', sqlerrm);
end $f$;
create function pg_temp.rvm(p_mid uuid, p_to text default 'cancelled') returns jsonb language plpgsql as $f$
declare m record;
begin
  select * into m from public.guard_movement_reports where id = p_mid;
  return public.gm_revert_movement(jsonb_build_object('id', p_mid, 'from', m.review_status, 'to_status', p_to,
    'expected_movement', jsonb_build_object('movement_type', m.movement_type, 'detachment_id', m.detachment_id, 'borrowed_to_detachment_id', m.borrowed_to_detachment_id, 'guard_id', m.guard_id, 'applied_seq', m.applied_seq),
    'reason', 'pgtap'));
exception when others then return jsonb_build_object('err', sqlstate, 'msg', sqlerrm);
end $f$;
create function pg_temp.rvs(p_k text) returns text language sql as $f$ select coalesce(v::jsonb->>'status', 'ERR' || coalesce(v::jsonb->>'err', '?')) || coalesce('/' || (v::jsonb->>'reason'), '') from t_x where k = p_k $f$;
create function pg_temp.mid(p_k text) returns uuid language sql as $f$ select (v::jsonb->>'id')::uuid from t_x where k = p_k $f$;
-- the guard's newest-first movement of a type (the one a filing made)
create function pg_temp.mof(p_gd int, p_type text) returns uuid language sql as $f$ select id from public.guard_movement_reports where guard_id = pg_temp.g(p_gd) and movement_type = p_type order by applied_seq desc nulls last limit 1 $f$;
-- one roster vacation (no request, no entry), an Assignment Order X applied over it with its own on-duty write at store 2: the shape every case below starts from
create function pg_temp.mkx(p_gd int, p_prior text default 'on_vacation_leave') returns uuid language plpgsql as $f$
declare v uuid;
begin
  v := pg_temp.mkao(p_gd, p_prior);
  perform pg_temp.setst(p_gd, 'on_duty', 2);
  return v;
end $f$;

-- BUG-1 (7001, through the public entries): roster vacation, AO X, sick M2 filed by the admin over X's on-duty state, M2 cancelled, then X cancelled
select pg_temp.mkg(7001); select pg_temp.setst(7001, 'on_vacation_leave'); insert into t_x values ('x7001', pg_temp.mkx(7001)::text);
select pg_temp.as_user('a8a8a8a8-0000-4000-8000-0000000000a1'); set local role authenticated;
insert into t_x values ('f7001', pg_temp.gfm(7001, 'on_sick_leave', 2, 0, 'on_duty')::text);
insert into t_x values ('c7001a', pg_temp.rvm(pg_temp.mid('f7001'))::text);
reset role;
insert into t_x values ('d7001', (select d.status || '/' || d.source from public.gm_leave_restore_decision(pg_temp.g(7001), 'on_vacation_leave', (select v::uuid from t_x where k = 'x7001')) d));
select pg_temp.as_user('a8a8a8a8-0000-4000-8000-0000000000a1'); set local role authenticated;
insert into t_x values ('c7001b', pg_temp.rvm((select v::uuid from t_x where k = 'x7001'))::text);
reset role;
select is((select (v::jsonb->>'status') || ':' || (v::jsonb->>'applied') from t_x where k = 'f7001') || '|' || pg_temp.rvs('c7001a') || '|' || (select leave_source from public.guard_movement_audit where movement_id = (select v::uuid from t_x where k = 'x7001') and op = 'insert'),
  'committed:true|committed|unbacked', 'setup BUG-1: the sick leave is filed and applied over the Assignment Order''s on-duty state, its cancel commits, and the order was applied over a roster vacation (unbacked)');
select is((select v from t_x where k = 'd7001'), 'on_vacation_leave/unbacked', '#3402 BUG-1 (reader): after the sick leave filed over the order is cancelled, the decision for the order is still the roster vacation (that cancel is no return to duty)');
select is(pg_temp.rvs('c7001b') || ':' || pg_temp.gst(7001), 'committed:on_vacation_leave@1', '#3402 BUG-1 (public entry): cancelling the order after the sick leave filed over it was cancelled puts the guard back on the roster vacation, not on duty');

-- BUG-2 (7002): sick M over a roster vacation, AO X over M, sick M2 over X's state; cancel M2, X, then M
select pg_temp.mkg(7002); select pg_temp.setst(7002, 'on_vacation_leave');
select pg_temp.as_user('a8a8a8a8-0000-4000-8000-0000000000a1'); set local role authenticated;
insert into t_x values ('fm7002', pg_temp.gfm(7002, 'on_sick_leave', 1, 0, 'on_vacation_leave')::text);
reset role;
insert into t_x values ('x7002', pg_temp.mkx(7002, 'on_sick_leave')::text);
select pg_temp.as_user('a8a8a8a8-0000-4000-8000-0000000000a1'); set local role authenticated;
insert into t_x values ('fm27002', pg_temp.gfm(7002, 'on_sick_leave', 2, 0, 'on_duty')::text);
insert into t_x values ('c7002a', pg_temp.rvm(pg_temp.mid('fm27002'))::text);
insert into t_x values ('c7002b', pg_temp.rvm((select v::uuid from t_x where k = 'x7002'))::text);
insert into t_x values ('c7002c', pg_temp.rvm(pg_temp.mid('fm7002'))::text);
reset role;
select is((select v::jsonb->>'applied' from t_x where k = 'fm7002') || ':' || (select v::jsonb->>'applied' from t_x where k = 'fm27002') || '|' || pg_temp.rvs('c7002a') || '|' || pg_temp.rvs('c7002b') || '|' || pg_temp.rvs('c7002c'), 'true:true|committed|committed|committed', 'setup BUG-2: both sick leaves are applied when filed and the three cancels commit');
select is(pg_temp.gst(7002), 'on_vacation_leave@1', '#3402 BUG-2: sick leave M over a roster vacation, an order X over it, sick leave M2 over X, M2 cancelled, X cancelled, M cancelled: the roster vacation is back, not on duty');

-- BUG-3 (7003 / 7004): the same shape through the bulk undo, both input orders
create function pg_temp.bulk(p_ids uuid[]) returns text language plpgsql as $f$
begin
  return (select string_agg(r.o_undone::text || ':' || coalesce(r.o_skip_reason, ''), ',' order by array_position(p_ids, r.o_movement_id)) from public.bulk_undo_guard_movement_rows(p_ids, array_fill(null::uuid, array[cardinality(p_ids)])) r);
exception when others then return 'ERR' || sqlstate;
end $f$;
select pg_temp.mkg(7003); select pg_temp.setst(7003, 'on_vacation_leave'); insert into t_x values ('x7003', pg_temp.mkx(7003)::text);
select pg_temp.mkg(7004); select pg_temp.setst(7004, 'on_vacation_leave'); insert into t_x values ('x7004', pg_temp.mkx(7004)::text);
select pg_temp.as_user('a8a8a8a8-0000-4000-8000-0000000000a1'); set local role authenticated;
insert into t_x values ('f7003', pg_temp.gfm(7003, 'on_sick_leave', 2, 0, 'on_duty')::text), ('f7004', pg_temp.gfm(7004, 'on_sick_leave', 2, 0, 'on_duty')::text);
insert into t_x values ('b7003a', pg_temp.bulk(array[(select v::uuid from t_x where k = 'x7003'), pg_temp.mid('f7003')]));
insert into t_x values ('b7003b', pg_temp.bulk(array[(select v::uuid from t_x where k = 'x7003')]));
insert into t_x values ('b7004', pg_temp.bulk(array[pg_temp.mid('f7004'), (select v::uuid from t_x where k = 'x7004')]));
reset role;
select is((select leave_source from public.guard_movement_audit where movement_id = (select v::uuid from t_x where k = 'x7003') and op = 'insert'), 'unbacked', 'setup BUG-3: the order''s apply is stamped unbacked over the roster vacation');
select is((select v from t_x where k = 'b7003a'), 'false:guard_moved,true:', '#3402 BUG-3 setup: [X, M2] in one call: X is skipped (the guard is on sick leave), M2 is undone');
select is((select v from t_x where k = 'b7003b') || ':' || pg_temp.gst(7003), 'true::on_vacation_leave@1', '#3402 BUG-3: then [X] alone puts the guard back on the roster vacation, not on duty');
select is((select v from t_x where k = 'b7004') || ':' || pg_temp.gst(7004), 'true:,true::on_vacation_leave@1', '#3402 BUG-3: [M2, X] in one call: both undone, the guard is on the roster vacation');

-- BUG-4 (7005 request, 7006 request with the movement kept by a foreign key, 7007 AWOL)
select pg_temp.mkg(7005); select pg_temp.setst(7005, 'on_vacation_leave'); insert into t_x values ('x7005', pg_temp.mkx(7005)::text);
select pg_temp.mkvl(7005, 7005, 0, 3);
select pg_temp.mkg(7006); select pg_temp.setst(7006, 'on_vacation_leave'); insert into t_x values ('x7006', pg_temp.mkx(7006)::text);
select pg_temp.mkvl(7006, 7006, 0, 3);
insert into public.awol_cases (employee_id, closing_movement_id, closed_at) values (pg_temp.g(7006), pg_temp.mvof(7006), now());
select pg_temp.mkg(7007); select pg_temp.setst(7007, 'on_vacation_leave'); insert into t_x values ('x7007', pg_temp.mkx(7007)::text);
select pg_temp.as_user('a8a8a8a8-0000-4000-8000-0000000000a1'); set local role authenticated;
insert into t_x values ('u7005', pg_temp.out(7005, 7005, 'cancelled')), ('u7006', pg_temp.rvt(7006, 7006, 'cancelled')::text);
insert into t_x values ('f7007', pg_temp.gfm(7007, 'awol_unverified', 2, 0, 'on_duty')::text);
reset role;

select pg_temp.as_user('a8a8a8a8-0000-4000-8000-0000000000a1'); set local role authenticated;
insert into t_x values ('c7005', pg_temp.rvm((select v::uuid from t_x where k = 'x7005'))::text);
reset role;
insert into t_x values ('d7006', (select d.status || '/' || d.source from public.gm_leave_restore_decision(pg_temp.g(7006), 'on_vacation_leave', (select v::uuid from t_x where k = 'x7006')) d));
select pg_temp.as_user('a8a8a8a8-0000-4000-8000-0000000000a1'); set local role authenticated;
insert into t_x values ('c7006', pg_temp.rvm((select v::uuid from t_x where k = 'x7006'))::text);
reset role;
set local role service_role;
insert into t_x values ('a7007', public.revert_awol_unverified(pg_temp.mid('f7007'))::text);
reset role;
select pg_temp.as_user('a8a8a8a8-0000-4000-8000-0000000000a1'); set local role authenticated;
insert into t_x values ('c7007', pg_temp.rvm((select v::uuid from t_x where k = 'x7007'))::text);
reset role;
select is((select v from t_x where k = 'u7005') || '|' || pg_temp.rvs('c7005') || '|' || pg_temp.gst(7005), 'restored:on_duty@2:cancelled|committed|on_vacation_leave@1', '#3402 BUG-4 (request): an approved vacation request materialized over the order''s on-duty state, undone through the request undo, then the order cancelled: the roster vacation is back, not on duty');
select is((select (v::jsonb->>'status') || ':' || (v::jsonb ? 'movement_kept')::text from t_x where k = 'u7006') || '|' || pg_temp.rvs('c7006') || '|' || pg_temp.gst(7006), 'restored:true|conflict/newer_movement|on_duty@2', '#3402 BUG-4 (request, movement kept by a foreign key): the movement is kept, so it is still the newer live one: the order''s cancel is refused newer_movement, as before');
select is((select v from t_x where k = 'd7006'), 'on_vacation_leave/unbacked', '#3402 BUG-4 (request, kept; reader): the decision for the order reads the roster vacation after the request undo');
select is((select v from t_x where k = 'a7007') || '|' || pg_temp.rvs('c7007') || '|' || pg_temp.gst(7007), 'true|committed|on_vacation_leave@1', '#3402 BUG-4 (AWOL): an AWOL entry filed over the order''s on-duty state, reverted, then the order cancelled: the roster vacation is back, not on duty');

-- 39. #3402 (continued): which writes are marked, what the reader does with a mark, the cases that stay returns, and who may read or write the mark table
--   Failure caught: (a) a writer that never writes its mark (plpgsql is not checked at CREATE); (b) a mark that exempts too much: a no-op or double write, a legacy movement, a movement applied EARLIER than the reverted one
--   (an equal or lower applied_seq), another guard's or another audit row's mark; (c) a roster return to duty after the order, or an undo whose stored prior was a leave, wrongly exempted; (d) a session role that can write, truncate
--   or (anon) read the mark table, or a service_role reader that loses the mark (the table privilege) .
select is((select string_agg(m.writer || ':' || m.guard_id::text, ',' order by m.writer) from public.gm_undo_duty_restore m where m.guard_id in (pg_temp.g(7001), pg_temp.g(7003), pg_temp.g(7005), pg_temp.g(7007))),
  'awol_revert:' || pg_temp.g(7007)::text || ',bulk_undo:' || pg_temp.g(7003)::text || ',commit_transition:' || pg_temp.g(7001)::text || ',request_undo:' || pg_temp.g(7005)::text,
  '#3402 marks: each of the four writers wrote exactly one mark row for its BUG case (single cancel, bulk undo, request undo, AWOL revert)');
select is((select count(*)::int from public.gm_undo_duty_restore m where m.guard_id = pg_temp.g(7006) and m.writer = 'request_undo' and m.movement_id = (select (v::jsonb->>'movement_kept')::uuid from t_x where k = 'u7006')), 1,
  '#3402 BUG-4 (kept movement): the request undo wrote its mark row against the movement the foreign key kept');
select is((select count(*)::int from public.gm_undo_duty_restore m where m.guard_id in (pg_temp.g(5170), pg_temp.g(5172), pg_temp.g(5191), pg_temp.g(5174))), 0,
  '#3402 CTL-5: an undo whose stored prior was a leave (decision-substitution or restore: the write is no nested undo of an on-duty filing) leaves no mark');
select is((select count(*)::int from public.gm_undo_duty_restore m where m.status_audit_id = (select min(s.id) from public.employees_status_audit s where s.employee_id = pg_temp.g(5510) and s.new_status = 'on_duty')), 0, '#3402 CTL-3: the N2 fixtures (an order''s own write, a cron catch-up) have no mark');

-- the reader with synthetic marks (the owner writes them here; every case reads guard 7010's decision for its order after the sick leave over it was cancelled)
create function pg_temp.rdr(p_gd int, p_x uuid) returns text language sql as $f$ select coalesce((select d.status || '/' || d.source from public.gm_leave_restore_decision(pg_temp.g(p_gd), 'on_vacation_leave', p_x) d), 'NULL') $f$;
select pg_temp.mkg(7010); select pg_temp.setst(7010, 'on_vacation_leave'); insert into t_x values ('x7010', pg_temp.mkx(7010)::text);
select pg_temp.as_user('a8a8a8a8-0000-4000-8000-0000000000a1'); set local role authenticated;
insert into t_x values ('f7010', pg_temp.gfm(7010, 'on_sick_leave', 2, 0, 'on_duty')::text);
insert into t_x values ('c7010', pg_temp.rvm(pg_temp.mid('f7010'))::text);
reset role;
insert into t_x values ('r7010_mark', pg_temp.rdr(7010, (select v::uuid from t_x where k = 'x7010')));
update public.gm_undo_duty_restore set applied_seq = (select applied_seq from public.guard_movement_reports where id = (select v::uuid from t_x where k = 'x7010')) where guard_id = pg_temp.g(7010);
insert into t_x values ('r7010_eq', pg_temp.rdr(7010, (select v::uuid from t_x where k = 'x7010')));
update public.gm_undo_duty_restore set applied_seq = applied_seq - 1 where guard_id = pg_temp.g(7010);
insert into t_x values ('r7010_lo', pg_temp.rdr(7010, (select v::uuid from t_x where k = 'x7010')));
update public.gm_undo_duty_restore set applied_seq = applied_seq + 100, guard_id = pg_temp.g(7001) where guard_id = pg_temp.g(7010);
insert into t_x values ('r7010_gd', pg_temp.rdr(7010, (select v::uuid from t_x where k = 'x7010')));
update public.gm_undo_duty_restore set guard_id = pg_temp.g(7010), status_audit_id = status_audit_id + 1000000 where guard_id = pg_temp.g(7001) and applied_seq > 100;
insert into t_x values ('r7010_row', pg_temp.rdr(7010, (select v::uuid from t_x where k = 'x7010')));
update public.gm_undo_duty_restore set status_audit_id = status_audit_id - 1000000 where guard_id = pg_temp.g(7010);
insert into t_x values ('r7010_back', pg_temp.rdr(7010, (select v::uuid from t_x where k = 'x7010')));
select is((select v from t_x where k = 'r7010_mark') || '|' || (select v from t_x where k = 'r7010_back'), 'on_vacation_leave/unbacked|on_vacation_leave/unbacked', '#3402 reader: the exact marked row of the sick leave''s cancel is no return (the decision names the vacation); a mark of a LATER application still exempts it');
select is((select v from t_x where k = 'r7010_eq') || '|' || (select v from t_x where k = 'r7010_lo'), 'NULL|NULL', '#3402 reader (strict >): a mark whose applied_seq is EQUAL to the order''s, or LOWER (a movement applied before it, or an old mark after a reapplication), exempts nothing: the cancel stays a return');
select is((select v from t_x where k = 'r7010_gd') || '|' || (select v from t_x where k = 'r7010_row'), 'NULL|NULL', '#3402 reader: another guard''s mark, and a mark naming another audit row, exempt nothing');

-- P1-1: a roster return after the order, then an undo whose write is a no-op (7011); a second status write nested in the undo (7012)
select pg_temp.mkg(7011); select pg_temp.setst(7011, 'on_vacation_leave'); insert into t_x values ('x7011', pg_temp.mkx(7011)::text); select pg_temp.mkvl(7011, 7011, 0, 3);
select pg_temp.setst(7011, 'on_duty');
select pg_temp.as_user('a8a8a8a8-0000-4000-8000-0000000000a1'); set local role authenticated;
insert into t_x values ('u7011', pg_temp.out(7011, 7011, 'cancelled'));
insert into t_x values ('c7011', pg_temp.rvm((select v::uuid from t_x where k = 'x7011'))::text);
reset role;
select is((select v from t_x where k = 'u7011') || '|' || pg_temp.rvs('c7011') || '|' || pg_temp.gst(7011) || '|' || (select count(*)::int from public.gm_undo_duty_restore where guard_id = pg_temp.g(7011)),
  'restored:on_duty@2:cancelled|committed|on_duty@1|0', '#3402 P1-1: the guard is returned to duty by the roster after the request was posted; the request undo then writes nothing new (no mark, the genuine return stays one): the order''s cancel puts the guard on duty');
select pg_temp.mkg(7012); select pg_temp.setst(7012, 'on_vacation_leave'); insert into t_x values ('x7012', pg_temp.mkx(7012)::text);
create function pg_temp.um2_extra() returns trigger language plpgsql security definer as $f$
begin insert into public.employees_status_audit (employee_id, old_status, new_status) values (new.id, 'on_duty', 'on_duty'); return new; end $f$;
create trigger zz_um2 after update of status on public.employees for each row when (new.id = 'e8e8e8e8-0000-4000-8000-000000007012' and old.status = 'on_sick_leave' and new.status = 'on_duty') execute function pg_temp.um2_extra();
select pg_temp.as_user('a8a8a8a8-0000-4000-8000-0000000000a1'); set local role authenticated;
insert into t_x values ('f7012', pg_temp.gfm(7012, 'on_sick_leave', 2, 0, 'on_duty')::text);
insert into t_x values ('c7012a', pg_temp.rvm(pg_temp.mid('f7012'))::text);
reset role;
drop trigger zz_um2 on public.employees;
select pg_temp.as_user('a8a8a8a8-0000-4000-8000-0000000000a1'); set local role authenticated;
insert into t_x values ('c7012b', pg_temp.rvm((select v::uuid from t_x where k = 'x7012'))::text);
reset role;
select is(pg_temp.rvs('c7012a') || '|' || (select count(*)::int from public.gm_undo_duty_restore where guard_id = pg_temp.g(7012)) || '|' || pg_temp.rvs('c7012b') || ':' || pg_temp.gst(7012), 'committed|0|committed:on_duty@1', '#3402 P1-1: when a second status write of the guard is nested in the undo (two new audit rows) no mark is written and the cancel stays a return (fails closed, as before)');

-- D4: a movement with no applied_seq (7013) and one applied between the sequence and the stamps (non-NULL applied_seq, an unstamped apply event, 7014) are never marked
select pg_temp.mkg(7013); select pg_temp.setst(7013, 'on_vacation_leave'); insert into t_x values ('x7013', pg_temp.mkx(7013)::text);
select pg_temp.mkg(7014); select pg_temp.setst(7014, 'on_vacation_leave'); insert into t_x values ('x7014', pg_temp.mkx(7014)::text);
select pg_temp.as_user('a8a8a8a8-0000-4000-8000-0000000000a1'); set local role authenticated;
insert into t_x values ('f7013', pg_temp.gfm(7013, 'on_sick_leave', 2, 0, 'on_duty')::text), ('f7014', pg_temp.gfm(7014, 'on_sick_leave', 2, 0, 'on_duty')::text);
reset role;
set local session_replication_role = replica;
update public.guard_movement_reports set applied_seq = null where id = pg_temp.mid('f7013');
set local session_replication_role = origin;
update public.guard_movement_audit set status_seq = null where movement_id = pg_temp.mid('f7014') and op = 'insert';
select pg_temp.as_user('a8a8a8a8-0000-4000-8000-0000000000a1'); set local role authenticated;
insert into t_x values ('c7013a', pg_temp.rvm(pg_temp.mid('f7013'))::text), ('c7014a', pg_temp.rvm(pg_temp.mid('f7014'))::text);
insert into t_x values ('c7013b', pg_temp.rvm((select v::uuid from t_x where k = 'x7013'))::text), ('c7014b', pg_temp.rvm((select v::uuid from t_x where k = 'x7014'))::text);
reset role;
select is(pg_temp.rvs('c7013a') || ':' || pg_temp.rvs('c7014a') || '|' || (select count(*)::int from public.gm_undo_duty_restore where guard_id in (pg_temp.g(7013), pg_temp.g(7014))) || '|' || pg_temp.gst(7013) || ',' || pg_temp.gst(7014), 'conflict/newer_movement:committed|0|on_sick_leave@2,on_duty@1',
  '#3402 D4: a sick leave with no applied_seq (its cancel is refused as before: the order counts as newer), and one whose apply event was never stamped, are not marked: the order''s cancel stays a return (the old behaviour for legacy movements)');

-- D1b: a movement filed (pending) BEFORE the order and applied AFTER it is judged by apply order (7015); a roster return between the order and its cancel stays a return (7016, CTL-1)
select pg_temp.mkg(7015); select pg_temp.setst(7015, 'on_vacation_leave');
with ins as (insert into public.guard_movement_reports (submitted_by, guard_id, detachment_id, movement_type, effective_date, expected_return, review_status, applied_to_status)
  values ('a8a8a8a8-0000-4000-8000-0000000000a3', pg_temp.g(7015), pg_temp.dt(2), 'on_sick_leave', pg_temp.d(0), pg_temp.d(0), 'pending', false) returning id)
  insert into t_x select 'm3_7015', id::text from ins;
insert into t_x values ('x7015', pg_temp.mkx(7015)::text);
update public.guard_movement_reports set review_status = 'acknowledged', applied_to_status = true, prior_status = 'on_duty', prior_detachment_id = pg_temp.dt(2) where id = (select v::uuid from t_x where k = 'm3_7015');
select pg_temp.setst(7015, 'on_sick_leave');
select pg_temp.mkg(7016); select pg_temp.setst(7016, 'on_vacation_leave'); insert into t_x values ('x7016', pg_temp.mkx(7016)::text); select pg_temp.setst(7016, 'on_sick_leave'); select pg_temp.setst(7016, 'on_duty');
select pg_temp.as_user('a8a8a8a8-0000-4000-8000-0000000000a1'); set local role authenticated;
insert into t_x values ('c7015a', pg_temp.rvm((select v::uuid from t_x where k = 'm3_7015'))::text);
insert into t_x values ('c7015b', pg_temp.rvm((select v::uuid from t_x where k = 'x7015'))::text);
insert into t_x values ('c7016', pg_temp.rvm((select v::uuid from t_x where k = 'x7016'))::text);
reset role;
select is(pg_temp.rvs('c7015a') || ':' || pg_temp.rvs('c7015b') || ':' || pg_temp.gst(7015), 'committed:committed:on_vacation_leave@1', '#3402 D1b: a sick leave filed before the order but applied after it is undone, then the order: the roster vacation is back (apply order decides)');
select is(pg_temp.rvs('c7016') || ':' || pg_temp.gst(7016) || '|' || (select count(*)::int from public.gm_undo_duty_restore where guard_id = pg_temp.g(7016)), 'committed:on_duty@1|0', '#3402 CTL-1: a roster return to duty between the order and its cancel is a real return: on duty (no mark)');

-- R1-B1 (guard 7020): the request undo proves "stored prior on_duty" from the request's ledger row. Failure caught: a store-only change supersedes that row and licence_posting_prune() deletes it after 90 days while the
-- guard is still on the vacation request; the undo then wrote on_duty with NO mark, and the order's cancel counted it as a return to duty (the guard ended on duty, the roster vacation lost). The prune keeps a ledger row a live posting names.
-- (One transaction: the supersede is written directly, the way the ledger tests above do it; the real store-only change in a later transaction takes rule 4 of the employees trigger, the same row state.)
select pg_temp.mkg(7020); select pg_temp.setst(7020, 'on_vacation_leave'); insert into t_x values ('x7020', pg_temp.mkx(7020)::text);
select pg_temp.mkvl(7020, 7020, 0, 3);
update public.licence_applied_ops set superseded_at = now() - interval '100 days' where request_id = pg_temp.q(7020);
select public.licence_posting_prune();
select pg_temp.as_user('a8a8a8a8-0000-4000-8000-0000000000a1'); set local role authenticated;
insert into t_x values ('u7020', pg_temp.out(7020, 7020, 'cancelled'));
insert into t_x values ('c7020', pg_temp.rvm((select v::uuid from t_x where k = 'x7020'))::text);
reset role;
select is((select count(*)::int from public.licence_applied_ops where request_id = pg_temp.q(7020)), 1, '#3402 R1-B1 (prune): a ledger row superseded over 90 days ago stays while a live posting of its request names it');
select is((select v from t_x where k = 'u7020') || '|' || pg_temp.rvs('c7020') || '|' || pg_temp.gst(7020) || '|' || (select count(*)::int from public.gm_undo_duty_restore where guard_id = pg_temp.g(7020)),
  'restored:on_duty@2:cancelled|committed|on_vacation_leave@1|1', '#3402 R1-B1: a vacation request over the order, its superseded ledger row kept by the prune, then the request undone and the order cancelled: the request undo still wrote its mark, the roster vacation is back, not on duty');

-- ACL (guard 7019: the BUG-1 shape up to the cancel of the sick leave, so one mark is on file): service_role, an admin, a supervisor and anon
select pg_temp.mkg(7019); select pg_temp.setst(7019, 'on_vacation_leave'); insert into t_x values ('x7019', pg_temp.mkx(7019)::text);
select pg_temp.as_user('a8a8a8a8-0000-4000-8000-0000000000a1'); set local role authenticated;
insert into t_x values ('f7019', pg_temp.gfm(7019, 'on_sick_leave', 2, 0, 'on_duty')::text);
insert into t_x values ('c7019', pg_temp.rvm(pg_temp.mid('f7019'))::text);
insert into t_x values ('acl_admin', pg_temp.rdr(7019, (select v::uuid from t_x where k = 'x7019')) || '|' || (select count(*) from public.gm_undo_duty_restore where guard_id = pg_temp.g(7019))::text || '|' || coalesce(public.gm_leave_still_held(pg_temp.g(7019), 'on_vacation_leave', (select v::uuid from t_x where k = 'x7019')), 'NULL'));
reset role;
set local role service_role;
insert into t_x values ('acl_svc', pg_temp.rdr(7019, (select v::uuid from t_x where k = 'x7019')) || '|' || (select count(*) from public.gm_undo_duty_restore where guard_id = pg_temp.g(7019))::text || '|' || coalesce(public.gm_leave_still_held(pg_temp.g(7019), 'on_vacation_leave', (select v::uuid from t_x where k = 'x7019')), 'NULL'));
select throws_ok($$insert into public.gm_undo_duty_restore (status_audit_id, guard_id, movement_id, applied_seq, writer) values (1, gen_random_uuid(), gen_random_uuid(), 1, 'bulk_undo')$$, '42501', null, '#3402 deny: service_role cannot INSERT a mark');
select throws_ok($$update public.gm_undo_duty_restore set applied_seq = 0$$, '42501', null, '#3402 deny: service_role cannot UPDATE a mark');
select throws_ok($$delete from public.gm_undo_duty_restore$$, '42501', null, '#3402 deny: service_role cannot DELETE a mark');
select throws_ok($$truncate public.gm_undo_duty_restore$$, '42501', null, '#3402 deny: service_role cannot TRUNCATE the mark table');
reset role;
select pg_temp.as_user('a8a8a8a8-0000-4000-8000-0000000000a1'); set local role authenticated;
select throws_ok($$insert into public.gm_undo_duty_restore (status_audit_id, guard_id, movement_id, applied_seq, writer) values (1, gen_random_uuid(), gen_random_uuid(), 1, 'bulk_undo')$$, '42501', null, '#3402 deny: an admin session cannot INSERT a mark');
select is(pg_temp.try_dml_msg('update public.gm_undo_duty_restore set applied_seq = 0'), '42501|permission denied for table gm_undo_duty_restore', '#3402 deny: an admin session cannot UPDATE a mark');
select throws_ok($$delete from public.gm_undo_duty_restore$$, '42501', null, '#3402 deny: an admin session cannot DELETE a mark');
select throws_ok($$truncate public.gm_undo_duty_restore$$, '42501', null, '#3402 deny: an admin session cannot TRUNCATE the mark table');
-- a forged note call (a status that is no leave / a source that is no verdict) writes no mark: there is no function for statement text to impersonate
select throws_ok($$select public.gm_note_leave_restore(pg_temp.g(7019), 'on_duty', 'snapshot', null, 'request_undo')$$, '22023', null, '#3402 deny: the note helper still refuses a source outside backed / unbacked (22023)');
insert into t_x values ('forge', coalesce(public.gm_note_leave_restore(pg_temp.g(7019), 'on_duty', 'unbacked', null, 'request_undo')::text, 'NULL'));
reset role;
select pg_temp.as_user('a8a8a8a8-0000-4000-8000-0000000000a3'); set local role authenticated;
insert into t_x values ('acl_sup', (select count(*) from public.gm_undo_duty_restore)::text);
reset role;
set local role anon;
select throws_ok($$select count(*) from public.gm_undo_duty_restore$$, '42501', null, '#3402 deny: anon cannot read the mark table');
select throws_ok($$select * from public.gm_leave_restore_decision(null, 'on_vacation_leave', null)$$, '42501', null, '#3402 deny: anon cannot call the reader');
reset role;
select is((select v from t_x where k = 'acl_admin'), 'on_vacation_leave/unbacked|1|on_vacation_leave', '#3402 allow: an admin session reads the mark and the preview (gm_leave_still_held) names the vacation');
select is((select v from t_x where k = 'acl_svc'), 'on_vacation_leave/unbacked|1|on_vacation_leave', '#3402 allow: service_role reads the mark through the table privilege (RLS bypass is not enough without it): the decision and the thin wrapper are right');
select is((select v from t_x where k = 'acl_sup') || '|' || (select v from t_x where k = 'forge') || '|' || (select count(*)::int from public.gm_undo_duty_restore where guard_id = pg_temp.g(7019)), '0|NULL|1', '#3402 deny: a supervisor sees no mark row (the preview then gives today''s answer); the forged note calls wrote no mark');
select is((select string_agg(x.r || ':' || has_table_privilege(x.r, 'public.gm_undo_duty_restore', 'SELECT')::text || has_table_privilege(x.r, 'public.gm_undo_duty_restore', 'INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER')::text, ',' order by x.r) from unnest(array['anon', 'authenticated', 'service_role']) x(r)),
  'anon:falsefalse,authenticated:truefalse,service_role:truefalse', '#3402 catalog: SELECT for authenticated and service_role only, no write-class privilege for any session role, nothing for anon');
select is((select c.relrowsecurity::text || ':' || c.relforcerowsecurity::text || ':' || (select count(*) from pg_policy p where p.polrelid = c.oid)::text || ':' || (c.relowner = (select proowner from pg_proc where oid = 'public.gm_commit_transition(jsonb)'::regprocedure))::text from pg_class c where c.oid = 'public.gm_undo_duty_restore'::regclass),
  'true:false:1:true', '#3402 catalog: RLS on, no FORCE, one policy, owned by the owner of the writers');
select set_eq($$select p.proname::text from pg_proc p where p.pronamespace = 'public'::regnamespace and p.prosrc like '%gm_undo_duty_restore%'$$,
  $$values ('gm_leave_restore_decision'), ('gm_commit_transition'), ('bulk_undo_guard_movement_rows'), ('gm_revert_request_bound'), ('revert_awol_unverified')$$,
  '#3402 catalog: exactly the reader and the four writers name the mark table (a later writer must be added here on purpose; the service-only wrapper gm_revert_request_restoring_guard is NOT one of them: D5, a pinned limit)');
select is((select md5(prosrc) from pg_proc where oid = 'public.gm_revert_request_restoring_guard(uuid,text,jsonb,jsonb,uuid,uuid,boolean,boolean,text,uuid)'::regprocedure), 'd1c0aead289cb0546dd2f32afe4f4c1f', '#3402 D5: the service-only wrapper keeps its body (it writes no mark)');

select * from finish();
rollback;
