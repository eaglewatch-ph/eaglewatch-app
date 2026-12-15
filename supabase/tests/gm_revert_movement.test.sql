-- #2900 PR 3 (migrations 20270128110000..20270128130000): gm_revert_movement, the back-to-duty close under the guard lock (#3336), the DEFINER bulk undo and the owner-only movement core.
-- Real session roles (`set local role` + request.jwt.claims). Run by `supabase test db`. Each case names the production failure it catches. Synthetic fixtures only; everything rolls back.
begin;
create extension if not exists pgtap with schema extensions;
select no_plan();

-- users: 2 Deployment editor, 3 read-only-Deployment admin, 4 ACTIVE supervisor with a leftover unrestricted Deployment classification
insert into auth.users (id, email, aud, role) select ('b4b4b4b4-0000-4000-8000-0000000000a' || n)::uuid, 'pgtap-grv' || n || '@pgtap.invalid', 'authenticated', 'authenticated' from generate_series(2, 4) n;
insert into public.admin_section_restrictions (classification, section_key, restricted_action) values ('accounting', 'deployment', 'write') on conflict do nothing;
update public.profiles set roles = array['admin'], admin_classifications = array['deployment'], status = 'active' where id = 'b4b4b4b4-0000-4000-8000-0000000000a2';
update public.profiles set roles = array['admin'], admin_classifications = array['accounting'], status = 'active' where id = 'b4b4b4b4-0000-4000-8000-0000000000a3';
update public.profiles set roles = array['supervisor'], admin_classifications = array['deployment'], status = 'active' where id = 'b4b4b4b4-0000-4000-8000-0000000000a4';
insert into public.clients (id, name) values ('c4c4c4c4-0000-4000-8000-000000000001', 'pgTAP GRV Client');
insert into public.detachments (id, name, area, city, client_id, start_date) values ('d4d4d4d4-0000-4000-8000-000000000001', 'pgTAP GRV D1', 'NCR', 'Pgtap City', 'c4c4c4c4-0000-4000-8000-000000000001', '2025-01-01');

create function pg_temp.g(n int) returns uuid language sql immutable as $f$ select ('e4e4e4e4-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid $f$;
create function pg_temp.m(n int) returns uuid language sql immutable as $f$ select ('b5b5b5b5-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid $f$;
create function pg_temp.d1() returns uuid language sql immutable as $f$ select 'd4d4d4d4-0000-4000-8000-000000000001'::uuid $f$;
create function pg_temp.uid(n int) returns uuid language sql immutable as $f$ select ('b4b4b4b4-0000-4000-8000-0000000000a' || n)::uuid $f$;
create function pg_temp.as_user(n int) returns void language sql as $f$ select set_config('request.jwt.claims', '{"sub":"b4b4b4b4-0000-4000-8000-0000000000a' || n || '","role":"authenticated"}', true) $f$;
create function pg_temp.try(p_sql text) returns text language plpgsql as $f$
declare r text;
begin execute p_sql into r; return coalesce(r, 'null'); exception when others then return sqlstate || '|' || sqlerrm; end $f$;
create function pg_temp.call(p_user int, p_fn text, p jsonb) returns text language plpgsql as $f$
begin perform pg_temp.as_user(p_user); return pg_temp.try(format('select public.%I(%L)::text', p_fn, p)); end $f$;
-- a movement row (the keys given are inserted, the rest take their defaults)
create function pg_temp.mk(n int, p_guard int, p_type text, p_review text, p_extra jsonb default '{}') returns void language plpgsql as $f$
declare
  j jsonb := jsonb_build_object('id', pg_temp.m(n), 'guard_id', pg_temp.g(p_guard), 'detachment_id', pg_temp.d1(), 'movement_type', p_type, 'effective_date', '2026-12-01',
                                'review_status', p_review, 'submitted_by', pg_temp.uid(2), 'applied_to_status', false) || p_extra;
  cols text := (select string_agg(quote_ident(k), ', ') from jsonb_object_keys(j) k);
begin
  execute format('insert into public.guard_movement_reports (%s) select %s from jsonb_populate_record(null::public.guard_movement_reports, %L)', cols, cols, j);
end $f$;
-- the revert payload the app builds for movement n
create function pg_temp.rp(n int, p_from text, p_to text, p_extra jsonb default '{}') returns jsonb language sql as $f$
  select jsonb_build_object('id', r.id, 'from', p_from, 'to_status', p_to, 'reason', 'r',
           'expected_movement', jsonb_build_object('movement_type', r.movement_type, 'detachment_id', r.detachment_id, 'borrowed_to_detachment_id', r.borrowed_to_detachment_id, 'guard_id', r.guard_id, 'applied_seq', r.applied_seq)) || p_extra
    from public.guard_movement_reports r where r.id = pg_temp.m(n) $f$;
create function pg_temp.world() returns text language sql security definer as $f$
  select md5(coalesce((select string_agg(to_jsonb(r)::text, '|' order by r.id) from public.guard_movement_reports r where r.id::text like 'b5b5b5b5%'), '')
          || coalesce((select string_agg(to_jsonb(e)::text, '|' order by e.id) from public.employees e where e.id::text like 'e4e4e4e4%'), '')
          || (select count(*) from public.guard_movement_transition_audit a where a.movement_id::text like 'b5b5b5b5%')::text) $f$;
create function pg_temp.est(n int) returns text language sql security definer as $f$ select e.status from public.employees e where e.id = pg_temp.g(n) $f$;
create function pg_temp.esd(n int) returns text language sql security definer as $f$ select e.status || '|' || coalesce(e.detachment_id::text, '-') from public.employees e where e.id = pg_temp.g(n) $f$;
create function pg_temp.qs(p_sql text) returns text language plpgsql security definer as $f$ declare r text; begin execute p_sql into r; return r; end $f$;
create function pg_temp.lk(a text, pat text, d text) returns text language sql as $f$ select ok(a like pat, d) $f$;
create temp table t_w(k text primary key, v text);
grant all on t_w to authenticated;

insert into public.employees (id, employee_type, status, detachment_id) select pg_temp.g(n), 'guard', 'on_duty', pg_temp.d1() from generate_series(1, 40) n;
update public.employees set status = 'on_sick_leave' where id in (pg_temp.g(1), pg_temp.g(2), pg_temp.g(3));
-- applied sick leaves (the guard was on vacation leave before it): 1 = the real revert, 2 = refusals, 3 = forged keys
select pg_temp.mk(n, n, 'on_sick_leave', 'acknowledged', jsonb_build_object('applied_to_status', true, 'prior_status', 'on_vacation_leave')) from generate_series(1, 3) n;
select pg_temp.mk(4, 4, 'on_sick_leave', 'pending');                                           -- unapplied: not a revert
-- #3336 fixtures: guard 7 = approved request + a fresh applied order (the close works); guard 8 = the same, then a leave applied after the order (stale); guard 9 = order applied BEFORE the approval stamp
select pg_temp.mk(70, 7, 'request_back_to_duty', 'approved_back_to_duty', jsonb_build_object('prior_status', 'on_sick_leave'));
select pg_temp.mk(71, 7, 'assignment_order', 'acknowledged', jsonb_build_object('applied_to_status', true, 'prior_status', 'on_duty'));
select pg_temp.mk(80, 8, 'request_back_to_duty', 'approved_back_to_duty', jsonb_build_object('prior_status', 'on_sick_leave'));
select pg_temp.mk(81, 8, 'assignment_order', 'acknowledged', jsonb_build_object('applied_to_status', true, 'prior_status', 'on_duty'));
select pg_temp.mk(82, 8, 'on_sick_leave', 'acknowledged', jsonb_build_object('applied_to_status', true, 'prior_status', 'on_duty'));   -- applied AFTER the order (higher applied_seq)
select pg_temp.mk(90, 9, 'request_back_to_duty', 'approved_back_to_duty', jsonb_build_object('prior_status', 'on_sick_leave'));
select pg_temp.mk(91, 9, 'assignment_order', 'acknowledged', jsonb_build_object('applied_to_status', true, 'prior_status', 'on_duty'));
update public.guard_movement_reports set rbtd_approved_seq = (select applied_seq + 1000 from public.guard_movement_reports where id = pg_temp.m(91)) where id = pg_temp.m(90);
select pg_temp.mk(100, 10, 'request_back_to_duty', 'pending');                                  -- approval stamps the sequence

set local role authenticated;

-- ---- refusals first (nothing may be written) -----------------------------------------------------------------------------------------------------
insert into t_w values ('w0', pg_temp.world());
select is(left(pg_temp.call(3, 'gm_revert_movement', pg_temp.rp(2, 'acknowledged', 'cancelled')), 5), '42501', 'a read-only-Deployment admin is refused (catches a revert gate that checks only the admin tier)');
select is(left(pg_temp.call(4, 'gm_revert_movement', pg_temp.rp(2, 'acknowledged', 'cancelled')), 5), '42501', 'an active supervisor with a leftover Deployment classification is refused (catches a right that checks the classification, not the tier)');
select is(left(pg_temp.call(2, 'gm_revert_movement', pg_temp.rp(3, 'acknowledged', 'cancelled', '{"audit":{"actor_id":"00000000-0000-4000-8000-000000000001"}}')), 5), '22023', 'a caller-supplied audit object is refused (catches a DEFINER body that still forwards the caller JSON: forged audit rows)');
select is(left(pg_temp.call(2, 'gm_revert_movement', pg_temp.rp(3, 'acknowledged', 'cancelled', '{"update":{"review_status":"cancelled"},"employee":{"id":"x","status":"resigned"},"linked":{"id":"y"}}')), 5), '22023', 'update / employee / linked payloads are refused (catches a caller-chosen guard patch)');
select pg_temp.lk(pg_temp.call(2, 'gm_revert_movement', pg_temp.rp(4, 'pending', 'cancelled')), '22023|use_review%', 'an unapplied report is routed to gm_review_movement (catches a revert entry point that cancels unapplied rows without the review rules)');
select pg_temp.lk(pg_temp.call(2, 'gm_revert_movement', pg_temp.rp(3, 'acknowledged', 'cancelled', jsonb_build_object('record_only', true, 'expected_status', 'on_sick_leave', 'expected_detachment_id', pg_temp.d1()))), '22023|record_only_refused%', 'record-only is refused while the real revert is possible (catches a guard left on the leave after a "cancel the record only")');
select pg_temp.lk(pg_temp.call(2, 'gm_review_movement', jsonb_build_object('id', pg_temp.m(3), 'from', 'acknowledged', 'to_status', 'cancelled')), '22023|use_revert%', 'the review entry point still refuses an applied row (the two entry points never both accept)');
insert into t_w values ('w1', pg_temp.world());
select is((select v from t_w where k = 'w1'), (select v from t_w where k = 'w0'), 'every refusal above left the movements, guards and audit rows byte for byte unchanged');

-- ---- the Deployment editor reverts: derived guard patch and audit row --------------------------------------------------------------------------
select is(pg_temp.call(2, 'gm_revert_movement', pg_temp.rp(1, 'acknowledged', 'cancelled')) like '%"status": "committed"%', true, 'a Deployment editor reverts an applied report (catches a revert entry point that refuses the legitimate path)');
select is(pg_temp.est(1), 'on_vacation_leave', 'the guard is put back to the STORED prior status (catches a patch taken from the caller)');
select is((select r.review_status || '|' || r.cancelled_by from public.guard_movement_reports r where r.id = pg_temp.m(1)), 'cancelled|' || pg_temp.uid(2), 'cancelled_by is auth.uid()');
select is((select a.actor_id::text || '|' || a.actor_role || '|' || a.from_status || '|' || a.to_status || '|' || a.reason from public.guard_movement_transition_audit a where a.movement_id = pg_temp.m(1)),
          pg_temp.uid(2) || '|admin|acknowledged|cancelled|r', 'the audit row is derived: the real actor and role (catches a forged audit actor)');

-- ---- #3336: the back-to-duty close is decided under the guard lock --------------------------------------------------------------------------------
select pg_temp.lk(pg_temp.call(2, 'gm_review_movement', jsonb_build_object('id', pg_temp.m(80), 'from', 'approved_back_to_duty', 'to_status', 'back_to_duty', 'resulting_movement_id', pg_temp.m(81))), '22023|bad_link%',
            'a leave applied after the order makes the close refuse (catches closing a request with a stale order: the #3336 race)');
select is((select r.review_status || '|' || coalesce(r.resulting_movement_id::text, '-') from public.guard_movement_reports r where r.id = pg_temp.m(80)), 'approved_back_to_duty|-', 'the stale close wrote nothing');
select pg_temp.lk(pg_temp.call(2, 'gm_review_movement', jsonb_build_object('id', pg_temp.m(90), 'from', 'approved_back_to_duty', 'to_status', 'back_to_duty', 'resulting_movement_id', pg_temp.m(91))), '22023|bad_link%',
            'an order applied BEFORE the approval stamp is refused (catches re-admitting an order applied while the request was still pending)');
select pg_temp.lk(pg_temp.call(2, 'gm_review_movement', jsonb_build_object('id', pg_temp.m(70), 'from', 'approved_back_to_duty', 'to_status', 'back_to_duty')), '22023|bad_link%', 'a close with no order is refused');
select is(pg_temp.call(2, 'gm_review_movement', jsonb_build_object('id', pg_temp.m(70), 'from', 'approved_back_to_duty', 'to_status', 'back_to_duty', 'resulting_movement_id', pg_temp.m(71))) like '%"status": "committed"%', true,
          'the fresh order closes its request (catches a close that refuses the legitimate flow)');
select is((select r.review_status || '|' || r.resulting_movement_id::text from public.guard_movement_reports r where r.id = pg_temp.m(70)), 'back_to_duty|' || pg_temp.m(71), 'the request is closed and linked in the same call');
select is(pg_temp.call(2, 'gm_review_movement', jsonb_build_object('id', pg_temp.m(100), 'from', 'pending', 'to_status', 'approved_back_to_duty')) like '%"status": "committed"%', true, 'approval commits');
select ok((select r.rbtd_approved_seq is not null from public.guard_movement_reports r where r.id = pg_temp.m(100)), 'the approval takes its sequence stamp (catches an approval that leaves the close without an ordering)');

-- ---- owner-only core: no session can reach it ---------------------------------------------------------------------------------------------------
select is(has_function_privilege('authenticated', 'public.gm_commit_transition(jsonb)', 'EXECUTE') or has_function_privilege('authenticated', 'public.gm_apply_update(uuid, text, jsonb)', 'EXECUTE')
          or has_function_privilege('authenticated', 'public.gm_commit_revert_checked(jsonb)', 'EXECUTE') or has_function_privilege('authenticated', 'public.bulk_undo_guard_movement(uuid[], uuid[])', 'EXECUTE'), false,
          'authenticated cannot execute the core, gm_apply_update, the old checked revert or the legacy bulk wrapper (catches the audit-forging path of #3148)');
select is(has_function_privilege('anon', 'public.gm_commit_transition(jsonb)', 'EXECUTE') or has_function_privilege('service_role', 'public.gm_commit_transition(jsonb)', 'EXECUTE'), false, 'anon and service_role cannot either');
select pg_temp.lk(pg_temp.call(2, 'gm_commit_transition', '{}'::jsonb), '42501|%', 'a direct call as a Deployment editor is denied');
select is(has_function_privilege('authenticated', 'public.gm_revert_movement(jsonb)', 'EXECUTE') and has_function_privilege('authenticated', 'public.bulk_undo_guard_movement_rows(uuid[], uuid[], boolean, text)', 'EXECUTE'), true, 'the DEFINER entry points keep their authenticated EXECUTE');
select is((select p.prosecdef from pg_proc p where p.oid = 'public.bulk_undo_guard_movement_rows(uuid[], uuid[], boolean, text)'::regprocedure), true, 'bulk undo is SECURITY DEFINER');
select pg_temp.as_user(3);
select pg_temp.lk(pg_temp.try(format('select count(*) from public.bulk_undo_guard_movement_rows(%L::uuid[], %L::uuid[])', array[pg_temp.m(2)], array[null::uuid])), '42501|%', 'a read-only-Deployment admin is refused by bulk undo with 42501, not a silent not_undoable');

-- ---- bulk undo ignores a forged episode id and refuses an ambiguous legacy episode, writing nothing for the row -------------------------------------
reset role;
set local session_replication_role = replica;
update public.employees set status = 'resigned' where id = pg_temp.g(5);
select pg_temp.mk(50, 5, 'resigned', 'acknowledged', jsonb_build_object('applied_to_status', true, 'prior_status', 'on_duty'));
insert into public.employee_employment_episodes (employee_id, start_date, end_date, exit_reason, source) values (pg_temp.g(5), '2020-01-01', '2026-12-02', 'resigned', 'manual'), (pg_temp.g(5), '2021-01-01', '2026-12-03', 'resigned', 'manual');
set local session_replication_role = origin;
set local role authenticated;
select pg_temp.as_user(2);
select is((select o_skip_reason from public.bulk_undo_guard_movement_rows(array[pg_temp.m(50)], array[(select id from public.employee_employment_episodes where employee_id = pg_temp.g(5) order by end_date limit 1)])), 'episode_unproven',
          'two candidate episodes: the undo is skipped even though the caller names one (catches reopening an unrelated episode by a caller-chosen id, G6)');
select is((select r.review_status from public.guard_movement_reports r where r.id = pg_temp.m(50)) || '|' || pg_temp.est(5), 'acknowledged|resigned', 'nothing was written for the skipped row (movement and guard untouched)');
select is(pg_temp.qs($$select count(*)::text from public.employee_employment_episodes where employee_id = 'e4e4e4e4-0000-4000-8000-000000000005' and exit_reason = 'resigned'$$), '2', 'no episode was reopened or deleted');

-- ---- more fixtures (as the owner): a proven episode, the prior-store histories, a bulk-applied-style order ------------------------------------------------
reset role;
insert into public.detachments (id, name, area, city, client_id, start_date) values ('d4d4d4d4-0000-4000-8000-000000000002', 'pgTAP GRV D2', 'NCR', 'Pgtap City', 'c4c4c4c4-0000-4000-8000-000000000001', '2025-01-01'),
  ('d4d4d4d4-0000-4000-8000-000000000003', 'pgTAP GRV Gone', 'NCR', 'Pgtap City', 'c4c4c4c4-0000-4000-8000-000000000001', '2025-01-01');
-- guard 11: an exit with its stored episode link (proven); a forged episode of guard 5 is named by the caller and must be ignored
set local session_replication_role = replica;
update public.employees set status = 'resigned' where id = pg_temp.g(11);
delete from public.employee_employment_episodes where employee_id = pg_temp.g(11) and exit_reason is null;
select pg_temp.mk(110, 11, 'resigned', 'acknowledged', jsonb_build_object('applied_to_status', true, 'prior_status', 'on_vacation_leave'));
insert into public.employee_employment_episodes (id, employee_id, start_date, end_date, exit_reason, source, exit_movement_id)
  values ('f4f4f4f4-0000-4000-8000-000000000011', pg_temp.g(11), '2020-01-01', '2026-12-02', 'resigned', 'manual', pg_temp.m(110));
set local session_replication_role = origin;
-- guard 12: assigned while it had NO store (the NULL prior store is the original snapshot); guard 13: its prior store was deleted afterwards (FK SET NULL)
update public.employees set detachment_id = null where id = pg_temp.g(12);
update public.employees set status = 'on_duty', detachment_id = pg_temp.d1() where id in (pg_temp.g(12), pg_temp.g(13), pg_temp.g(14));
select pg_temp.mk(120, 12, 'assignment_order', 'acknowledged', jsonb_build_object('applied_to_status', true, 'prior_status', 'on_vacation_leave', 'prior_detachment_id', null));
select pg_temp.mk(130, 13, 'assignment_order', 'acknowledged', jsonb_build_object('applied_to_status', true, 'prior_status', 'on_vacation_leave', 'prior_detachment_id', 'd4d4d4d4-0000-4000-8000-000000000003'));
delete from public.detachments where id = 'd4d4d4d4-0000-4000-8000-000000000003';
select pg_temp.mk(140, 14, 'assignment_order', 'acknowledged', jsonb_build_object('applied_to_status', true, 'prior_status', 'on_vacation_leave', 'prior_detachment_id', 'd4d4d4d4-0000-4000-8000-000000000002'));
-- guard 15: a plain applied sick leave whose delete is blocked by a trigger (the row-count check)
update public.employees set status = 'on_sick_leave' where id = pg_temp.g(15);
select pg_temp.mk(150, 15, 'on_sick_leave', 'acknowledged', jsonb_build_object('applied_to_status', true, 'prior_status', 'on_vacation_leave'));
create function pg_temp.swallow_delete() returns trigger language plpgsql as $f$ begin return null; end $f$;
create trigger zz_swallow_delete before delete on public.guard_movement_reports for each row when (old.id = 'b5b5b5b5-0000-4000-8000-000000000150') execute function pg_temp.swallow_delete();
-- a scratch table whose trigger (nested, depth 2) stamps the episode link, as the lifecycle trigger does on a terminal status change
create temp table nest(id int);
insert into nest values (1);
create function pg_temp.nest_stamp() returns trigger language plpgsql as $f$ begin update public.employee_employment_episodes set exit_movement_id = 'b5b5b5b5-0000-4000-8000-000000000001' where id = 'f4f4f4f4-0000-4000-8000-000000000011'; return new; end $f$;
create trigger nest_stamp before update on nest for each row execute function pg_temp.nest_stamp();
grant all on nest to authenticated;
set local role authenticated;
select pg_temp.as_user(2);

-- bulk undo: a proven stored link reopens exactly that episode, whatever episode the caller names (G6)
select is((select o_undone from public.bulk_undo_guard_movement_rows(array[pg_temp.m(110)], array[(select id from public.employee_employment_episodes where employee_id = pg_temp.g(5) order by end_date limit 1)])), true,
          'a proven exit episode is reopened and the undo goes through (catches an episode rule that refuses the legitimate undo)');
select is(pg_temp.qs($$select (e.exit_reason is null and e.exit_movement_id is null)::text from public.employee_employment_episodes e where e.id = 'f4f4f4f4-0000-4000-8000-000000000011'$$), 'true', 'the guard''s own episode was reopened (the owner-run undo may clear the protected link)');
select is(pg_temp.qs($$select count(*)::text from public.employee_employment_episodes where employee_id = 'e4e4e4e4-0000-4000-8000-000000000005' and exit_reason = 'resigned'$$), '2', 'the episodes of the OTHER guard the caller named stay closed (catches reopening an episode by a caller-chosen id)');
select is((select count(*)::int from public.guard_movement_reports where id = pg_temp.m(110)), 0, 'the undone movement is deleted');

-- bulk undo: a delete that removes no row rolls the whole undo back
select is(pg_temp.try(format('select count(*) from public.bulk_undo_guard_movement_rows(%L::uuid[], %L::uuid[])', array[pg_temp.m(150)], array[null::uuid])), 'P0002|bulk undo: the movement row was not deleted',
          'a delete that hits 0 rows raises (catches an undo reported as done while the movement row is still there)');
select is(pg_temp.est(15) || '|' || (select count(*)::int from public.guard_movement_reports where id = pg_temp.m(150)), 'on_sick_leave|1', 'and nothing was written: the guard is still on the leave');

-- bulk undo of an applied order (what bulk_apply_guard_movement files): the guard goes back to the prior status AND store
select is((select o_undone from public.bulk_undo_guard_movement_rows(array[pg_temp.m(140)], array[null::uuid])), true, 'an applied assignment order undoes in bulk');
select is(pg_temp.esd(14), 'on_vacation_leave|' || 'd4d4d4d4-0000-4000-8000-000000000002', 'the guard is back at the prior status and store');

-- prior-store rule: an originally-unassigned guard is restored to NO store; a store deleted afterwards is refused
select is(pg_temp.call(2, 'gm_revert_movement', pg_temp.rp(120, 'acknowledged', 'cancelled')) like '%"status": "committed"%', true, 'an order that was assigned while the guard had no store is undone (catches a blanket refusal of a NULL prior store)');
select is(pg_temp.esd(12), 'on_vacation_leave|-', 'the guard is restored with no store, as it was');
select pg_temp.lk(pg_temp.call(2, 'gm_revert_movement', pg_temp.rp(130, 'acknowledged', 'cancelled')), '22023|prior_store_missing%', 'a prior store deleted since the order is refused (catches a NULL left by the FK being restored as if it were the original)');
select is(pg_temp.esd(13) || '|' || (select review_status from public.guard_movement_reports where id = pg_temp.m(130)), 'on_duty|' || 'd4d4d4d4-0000-4000-8000-000000000001' || '|acknowledged', 'nothing was written for the refused row');

-- F2: a session may not re-point the exit link directly; the nested lifecycle-style stamp may
select pg_temp.lk(pg_temp.try($q$update public.employee_employment_episodes set exit_movement_id = 'b5b5b5b5-0000-4000-8000-000000000001' where employee_id = 'e4e4e4e4-0000-4000-8000-000000000005' returning id::text$q$), '42501|%', 'a session UPDATE of exit_movement_id is refused (catches a forged link that makes an undo reopen the wrong episode)');
select is(pg_temp.qs($$select count(*)::text from public.employee_employment_episodes where exit_movement_id is not null$$), '0', 'no link was written by the refused update');
select is(pg_temp.try($q$update nest set id = 2 returning id::text$q$), '2', 'a nested (depth 2) write of the link by the session passes (catches a trigger that would break every session terminal status change)');
select is(pg_temp.qs($$select e.exit_movement_id::text from public.employee_employment_episodes e where e.id = 'f4f4f4f4-0000-4000-8000-000000000011'$$), 'b5b5b5b5-0000-4000-8000-000000000001', 'and the nested stamp really wrote the link');

-- ---- the AO-cancel walk-back derives the request's prior_status from the STORED row (never from the caller) ------------------------------------------------------
-- guard 16: the request stored on_sick_leave (rbtd_leave_type), its order applied over on_vacation_leave; guard 17: the request stored no leave, so the walk-back falls back to the order's stored prior status
reset role;
select pg_temp.mk(160, 16, 'assignment_order', 'acknowledged', jsonb_build_object('applied_to_status', true, 'prior_status', 'on_vacation_leave', 'prior_detachment_id', pg_temp.d1()));
select pg_temp.mk(161, 16, 'request_back_to_duty', 'back_to_duty', jsonb_build_object('resulting_movement_id', pg_temp.m(160), 'rbtd_leave_type', 'on_sick_leave'));
select pg_temp.mk(170, 17, 'assignment_order', 'acknowledged', jsonb_build_object('applied_to_status', true, 'prior_status', 'on_vacation_leave', 'prior_detachment_id', pg_temp.d1()));
select pg_temp.mk(171, 17, 'request_back_to_duty', 'back_to_duty', jsonb_build_object('resulting_movement_id', pg_temp.m(170)));
set local role authenticated;
select pg_temp.as_user(2);
-- catches a revert that restores the wrong status on the request it walks back (the caller can send no linked / prior_status key at all: 'update / employee / linked payloads are refused' above)
select is(pg_temp.call(2, 'gm_revert_movement', pg_temp.rp(160, 'acknowledged', 'cancelled')) like '%"linked": "updated"%', true, 'cancelling the order walks its closed request back in the same call');
select is(pg_temp.qs($$select r.review_status || '|' || coalesce(r.prior_status, '-') || '|' || coalesce(r.resulting_movement_id::text, '-') from public.guard_movement_reports r where r.id = 'b5b5b5b5-0000-4000-8000-000000000161'$$),
          'approved_back_to_duty|on_sick_leave|-', 'the request''s prior_status is its STORED leave (not the order''s prior status, not the guard''s current one) and its order link is cleared');
select is(pg_temp.call(2, 'gm_revert_movement', pg_temp.rp(170, 'acknowledged', 'cancelled')) like '%"linked": "updated"%', true, 'the same walk-back for a request that stored no leave');
select is(pg_temp.qs($$select r.review_status || '|' || coalesce(r.prior_status, '-') || '|' || coalesce(r.resulting_movement_id::text, '-') from public.guard_movement_reports r where r.id = 'b5b5b5b5-0000-4000-8000-000000000171'$$),
          'approved_back_to_duty|on_vacation_leave|-', 'with no stored leave the request takes the order''s STORED prior status (never a caller value)');

-- ---- a row held in gm_untrusted_movements is refused by the revert, nothing written -------------------------------------------------------------------------------
reset role;
update public.employees set status = 'on_sick_leave' where id = pg_temp.g(18);
select pg_temp.mk(180, 18, 'on_sick_leave', 'acknowledged', jsonb_build_object('applied_to_status', true, 'prior_status', 'on_vacation_leave'));
insert into public.gm_untrusted_movements (movement_id, reason) values (pg_temp.m(180), 'pgtap: suspect provenance');
insert into t_w values ('h0', pg_temp.world());
set local role authenticated;
select pg_temp.as_user(2);
-- catches a held suspect row (a direct insert from before the lockdown) being reverted: the guard would be restored from a snapshot nobody vouched for
select pg_temp.lk(pg_temp.call(2, 'gm_revert_movement', pg_temp.rp(180, 'acknowledged', 'cancelled')), '22023|provenance_unverified%', 'a held row is refused provenance_unverified');
insert into t_w values ('h1', pg_temp.world());
select is((select v from t_w where k = 'h1'), (select v from t_w where k = 'h0'), 'the refusal wrote nothing: the movement, the guard and the audit rows are byte for byte unchanged');
-- control: once the hold is cleared the same call goes through (catches a hold that never lifts)
reset role;
update public.gm_untrusted_movements set cleared_at = now(), cleared_by = pg_temp.uid(2), clear_note = 'checked' where movement_id = pg_temp.m(180);
set local role authenticated;
select pg_temp.as_user(2);
select is(pg_temp.call(2, 'gm_revert_movement', pg_temp.rp(180, 'acknowledged', 'cancelled')) like '%"status": "committed"%', true, 'a cleared hold no longer blocks the revert');

-- ---- round 1 (R1-B1 / B4 / B6 / B7 / B8 / B10): each case below fails without its fix --------------------------------------------------------------------
reset role;
-- B1: guard 19's order was applied at D1, later edited to name D2, and the guard now stands at D2 (the row matches what the page read: only the audit shows the edit)
select pg_temp.mk(190, 19, 'assignment_order', 'acknowledged', jsonb_build_object('applied_to_status', true, 'prior_status', 'on_vacation_leave', 'prior_detachment_id', pg_temp.d1()));
update public.guard_movement_reports set detachment_id = 'd4d4d4d4-0000-4000-8000-000000000002' where id = pg_temp.m(190);
update public.employees set detachment_id = 'd4d4d4d4-0000-4000-8000-000000000002' where id = pg_temp.g(19);
-- B6: an applied approved request (the legacy shape the review entry point refuses with use_revert)
select pg_temp.mk(200, 21, 'request_back_to_duty', 'approved_back_to_duty', jsonb_build_object('applied_to_status', true, 'prior_status', 'on_sick_leave'));
-- B10: guard 22's order closed a request that is held; B4: guard 23's applied leave was retyped to an assignment order after its request was approved
update public.employees set status = 'on_sick_leave' where id = pg_temp.g(23);
select pg_temp.mk(220, 22, 'assignment_order', 'acknowledged', jsonb_build_object('applied_to_status', true, 'prior_status', 'on_vacation_leave', 'prior_detachment_id', pg_temp.d1()));
select pg_temp.mk(221, 22, 'request_back_to_duty', 'back_to_duty', jsonb_build_object('resulting_movement_id', pg_temp.m(220), 'rbtd_leave_type', 'on_sick_leave'));
insert into public.gm_untrusted_movements (movement_id, reason) values (pg_temp.m(221), 'pgtap: held request');
select pg_temp.mk(230, 23, 'request_back_to_duty', 'approved_back_to_duty', jsonb_build_object('prior_status', 'on_sick_leave'));
select pg_temp.mk(231, 23, 'on_sick_leave', 'acknowledged', jsonb_build_object('applied_to_status', true, 'prior_status', 'on_duty'));
update public.guard_movement_reports set movement_type = 'assignment_order' where id = pg_temp.m(231);
-- B8: guard 24's proven exit episode vanishes (a concurrent delete, simulated by a trigger that makes its reopening hit no row)
set local session_replication_role = replica;
update public.employees set status = 'resigned' where id = pg_temp.g(24);
delete from public.employee_employment_episodes where employee_id = pg_temp.g(24) and exit_reason is null;
select pg_temp.mk(240, 24, 'resigned', 'acknowledged', jsonb_build_object('applied_to_status', true, 'prior_status', 'on_vacation_leave'));
insert into public.employee_employment_episodes (id, employee_id, start_date, end_date, exit_reason, source, exit_movement_id)
  values ('f4f4f4f4-0000-4000-8000-000000000024', pg_temp.g(24), '2020-01-01', '2026-12-02', 'resigned', 'manual', pg_temp.m(240));
set local session_replication_role = origin;
create function pg_temp.swallow_update() returns trigger language plpgsql as $f$ begin return null; end $f$;
create trigger zz_swallow_update before update on public.employee_employment_episodes for each row when (old.id = 'f4f4f4f4-0000-4000-8000-000000000024') execute function pg_temp.swallow_update();
set local role authenticated;
select pg_temp.as_user(2);

-- B1: catches a real revert of an edited order (the guard would be moved back to a store the order never took them from); the page's own answer for an edited record is record-only
select pg_temp.lk(pg_temp.call(2, 'gm_revert_movement', pg_temp.rp(190, 'acknowledged', 'cancelled')), '%"reason": "record_edited"%', 'an edited order (audit shows a post-apply store edit) is record_edited for a real revert, even though the row matches what the page read');
select is(pg_temp.esd(19) || '|' || (select r.review_status from public.guard_movement_reports r where r.id = pg_temp.m(190)), 'on_duty|d4d4d4d4-0000-4000-8000-000000000002|acknowledged', 'and nothing was written');
-- B1 (allow): catches a dead end where the edited record's record-only confirmation is refused because the guard matches the edited fields
select is(pg_temp.call(2, 'gm_revert_movement', pg_temp.rp(190, 'acknowledged', 'cancelled', jsonb_build_object('record_only', true, 'expected_status', 'on_duty', 'expected_detachment_id', 'd4d4d4d4-0000-4000-8000-000000000002'))) like '%"status": "committed"%', true,
          'record-only is accepted for an edited record (catches the dead end after the page routes an edited record to record-only)');
select is(pg_temp.esd(19) || '|' || (select r.review_status from public.guard_movement_reports r where r.id = pg_temp.m(190)), 'on_duty|d4d4d4d4-0000-4000-8000-000000000002|cancelled', 'record-only cancelled the record and left the guard where they are');

-- B6: catches an applied approved request reset to pending / cancelled with no employee change (stuck: the review entry says use_revert, this one use_review)
select pg_temp.lk(pg_temp.call(2, 'gm_revert_movement', pg_temp.rp(200, 'approved_back_to_duty', 'pending')), '22023|not_revertable%', 'an applied approved request is not reset to pending (it would clear prior_status and keep the applied flag)');
select pg_temp.lk(pg_temp.call(2, 'gm_revert_movement', pg_temp.rp(200, 'approved_back_to_duty', 'cancelled')), '22023|not_revertable%', 'nor cancelled with the guard left applied');
select is((select r.review_status || '|' || r.prior_status || '|' || r.applied_to_status::text from public.guard_movement_reports r where r.id = pg_temp.m(200)), 'approved_back_to_duty|on_sick_leave|true', 'the applied request is unchanged');

-- B10: catches cancelling an order walking back (reopening, re-stamping, unlinking) a closed request that is held for a super-admin check
insert into t_w values ('b10a', pg_temp.qs($$select r.review_status || '|' || coalesce(r.resulting_movement_id::text, '-') || '|' || r.prior_status::text from public.guard_movement_reports r where r.id = 'b5b5b5b5-0000-4000-8000-000000000221'$$));
select pg_temp.lk(pg_temp.call(2, 'gm_revert_movement', pg_temp.rp(220, 'acknowledged', 'cancelled')), '22023|provenance_unverified%', 'cancelling the order is refused while its closed request is held');
select is((select r.review_status from public.guard_movement_reports r where r.id = pg_temp.m(220)) || '|' || pg_temp.est(22), 'acknowledged|on_duty', 'the order and the guard were not touched');
insert into t_w values ('b10b', pg_temp.qs($$select r.review_status || '|' || coalesce(r.resulting_movement_id::text, '-') || '|' || r.prior_status::text from public.guard_movement_reports r where r.id = 'b5b5b5b5-0000-4000-8000-000000000221'$$));
select is((select v from t_w where k = 'b10b'), (select v from t_w where k = 'b10a'), 'the held request kept its status, its order link and its prior status');
reset role;
update public.gm_untrusted_movements set cleared_at = now(), cleared_by = pg_temp.uid(2), clear_note = 'checked' where movement_id = pg_temp.m(221);
set local role authenticated;
select pg_temp.as_user(2);
select is(pg_temp.call(2, 'gm_revert_movement', pg_temp.rp(220, 'acknowledged', 'cancelled')) like '%"linked": "updated"%', true, 'once the hold is cleared the same cancel walks the request back (allow)');

-- B4: catches closing a request with a leave that was retyped to an assignment order (the guard is still on the leave)
select pg_temp.lk(pg_temp.call(2, 'gm_review_movement', jsonb_build_object('id', pg_temp.m(230), 'from', 'approved_back_to_duty', 'to_status', 'back_to_duty', 'resulting_movement_id', pg_temp.m(231))), '22023|bad_link%',
            'an order the guard is not standing under (a retyped leave: the guard is still on_sick_leave) cannot close the request');
select is((select r.review_status || '|' || coalesce(r.resulting_movement_id::text, '-') from public.guard_movement_reports r where r.id = pg_temp.m(230)), 'approved_back_to_duty|-', 'the request stayed approved and unlinked');

-- B8: catches an undo reported as done after the episode it should reopen was deleted (the restored guard would have no open episode)
select is(pg_temp.try(format('select count(*) from public.bulk_undo_guard_movement_rows(%L::uuid[], %L::uuid[])', array[pg_temp.m(240)], array[null::uuid])), 'P0002|bulk undo: the episode to reopen is gone',
          'a reopen that hits 0 rows raises (catches the undo going through with no open episode left)');
select is(pg_temp.est(24) || '|' || (select count(*)::int from public.guard_movement_reports where id = pg_temp.m(240)) || '|' || pg_temp.qs($$select count(*)::text from public.employee_employment_episodes where employee_id = 'e4e4e4e4-0000-4000-8000-000000000024' and exit_reason is null$$),
          'resigned|1|0', 'and the whole undo rolled back: the guard is still resigned, the movement is still there, no stray open episode');

-- B7: catches a session inserting a closed episode that carries a link bulk undo would trust ahead of the genuine, unlinked one
select is(pg_temp.try($q$insert into public.employee_employment_episodes (employee_id, start_date, end_date, exit_reason, source) values ('e4e4e4e4-0000-4000-8000-000000000025', '2020-01-01', '2020-06-01', 'resigned', 'manual') returning id::text$q$) ~ '^[0-9a-f-]{36}$', true,
          'allow: a session (admin) may still insert an episode with no link (catches an insert guard that breaks every plain episode insert)');
select pg_temp.lk(pg_temp.try($q$insert into public.employee_employment_episodes (employee_id, start_date, end_date, exit_reason, source, exit_movement_id) values ('e4e4e4e4-0000-4000-8000-000000000025', '2021-01-01', '2021-06-01', 'resigned', 'manual', 'b5b5b5b5-0000-4000-8000-000000000001') returning id::text$q$), '42501|employee_employment_episodes: exit_movement_id%',
            'deny: a session INSERT carrying exit_movement_id is refused');

-- ---- round 1 (R1-B2 / R1-B9) -----------------------------------------------------------------------------------------------------------------------------
reset role;
-- B9: guard 26's acknowledged order closed a request (completed, linked); B2: guard 100's approval stamp is read back below
select pg_temp.mk(260, 26, 'assignment_order', 'acknowledged', jsonb_build_object('applied_to_status', true, 'prior_status', 'on_vacation_leave', 'prior_detachment_id', pg_temp.d1()));
select pg_temp.mk(261, 26, 'request_back_to_duty', 'back_to_duty', jsonb_build_object('resulting_movement_id', pg_temp.m(260), 'rbtd_leave_type', 'on_vacation_leave'));
set local role authenticated;
select pg_temp.as_user(2);

-- B9: catches bulk undo deleting the order a completed request points at (the foreign key clears the link and the request stays 'back_to_duty' with nothing behind it)
select is((select o_skip_reason from public.bulk_undo_guard_movement_rows(array[pg_temp.m(260)], array[null::uuid])), 'linked_request', 'bulk undo skips an order a completed back-to-duty request links to');
select is((select r.review_status || '|' || coalesce(r.resulting_movement_id::text, '-') from public.guard_movement_reports r where r.id = pg_temp.m(261)), 'back_to_duty|' || pg_temp.m(260), 'the request keeps its status and its link');
select is((select r.review_status || '|' || r.applied_to_status::text from public.guard_movement_reports r where r.id = pg_temp.m(260)) || '|' || pg_temp.est(26), 'acknowledged|true|on_duty', 'the order is still there and the guard is untouched');
-- B9 (allow): the single cancel still walks the same request back
select is(pg_temp.call(2, 'gm_revert_movement', pg_temp.rp(260, 'acknowledged', 'cancelled')) like '%"linked": "updated"%', true, 'the single cancel of that order reopens the request (the path the bulk skip points to)');
select is((select r.review_status from public.guard_movement_reports r where r.id = pg_temp.m(261)), 'approved_back_to_duty', 'and the request is open again');

-- B2: catches a session clearing / setting the approval stamp (a cleared stamp lets a stale order close the request)
insert into t_w values ('b2a', pg_temp.qs($$select r.rbtd_approved_seq::text from public.guard_movement_reports r where r.id = 'b5b5b5b5-0000-4000-8000-000000000100'$$));
select pg_temp.lk(pg_temp.try($q$update public.guard_movement_reports set rbtd_approved_seq = null where id = 'b5b5b5b5-0000-4000-8000-000000000100' returning id::text$q$), '42501|permission denied for table guard_movement_reports%', 'deny: a session UPDATE clearing the approval stamp is refused (#2900 PR 8: 42501 for the missing UPDATE privilege; the stamp trigger behind it only ever fired for a session)');
select pg_temp.lk(pg_temp.try($q$update public.guard_movement_reports set rbtd_approved_seq = 1 where id = 'b5b5b5b5-0000-4000-8000-000000000100' returning id::text$q$), '42501|permission denied for table guard_movement_reports%', 'deny: nor setting it to another value');
select is(pg_temp.qs($$select r.rbtd_approved_seq::text from public.guard_movement_reports r where r.id = 'b5b5b5b5-0000-4000-8000-000000000100'$$), (select v from t_w where k = 'b2a'), 'the stamp is unchanged');
select pg_temp.lk(pg_temp.try($q$select pg_temp.mk(270, 27, 'request_back_to_duty', 'pending', '{"rbtd_approved_seq": 5}')$q$), '42501|permission denied for table guard_movement_reports%', 'deny: a session INSERT carrying a stamp is refused (PR 8: no INSERT privilege)');
select pg_temp.lk(pg_temp.try($q$select pg_temp.mk(271, 27, 'request_back_to_duty', 'pending')$q$), '42501|permission denied for table guard_movement_reports%', 'deny, PR 8 (was: allow, a session INSERT with no stamp still works): a session INSERT with no stamp is refused too (a supervisor files a request through gm_submit_movement)');
select is((select count(*)::int from public.guard_movement_reports where id in (pg_temp.m(270), pg_temp.m(271))), 0, 'and neither refused insert wrote a row');

-- ---- round 2 (R2-B2 / R2-B3) ------------------------------------------------------------------------------------------------------------------------------
reset role;
-- B2: guard 28's proven exit episode is EDITED (end date moved out of the 45-day window) after bulk undo proved it and before it reopens it (simulated by a trigger on the guard's restore write)
set local session_replication_role = replica;
update public.employees set status = 'resigned' where id = pg_temp.g(28);
delete from public.employee_employment_episodes where employee_id = pg_temp.g(28) and exit_reason is null;
select pg_temp.mk(280, 28, 'resigned', 'acknowledged', jsonb_build_object('applied_to_status', true, 'prior_status', 'on_vacation_leave'));
insert into public.employee_employment_episodes (id, employee_id, start_date, end_date, exit_reason, source, exit_movement_id)
  values ('f4f4f4f4-0000-4000-8000-000000000028', pg_temp.g(28), '2020-01-01', '2026-12-02', 'resigned', 'manual', pg_temp.m(280));
set local session_replication_role = origin;
create function pg_temp.edit_episode() returns trigger language plpgsql as $f$ begin update public.employee_employment_episodes set end_date = '2020-06-01' where id = 'f4f4f4f4-0000-4000-8000-000000000028' and end_date <> '2020-06-01'; return null; end $f$;
create trigger zz_edit_episode after update on public.employees for each row when (new.id = 'e4e4e4e4-0000-4000-8000-000000000028') execute function pg_temp.edit_episode();
-- B3: request 290 is pending and 291 flagged; a Deployment editor approves them with a direct status update (no stamp written by the caller)
select pg_temp.mk(290, 29, 'request_back_to_duty', 'pending');
select pg_temp.mk(291, 30, 'request_back_to_duty', 'flagged');
-- R2-B4: guard 31's request is approved; its applied sick leave (311) is retyped to an assignment order after it was applied, and HR then returns the guard to on_duty at the same store (no movement written)
select pg_temp.mk(310, 31, 'request_back_to_duty', 'approved_back_to_duty', jsonb_build_object('prior_status', 'on_sick_leave'));
update public.employees set status = 'on_sick_leave' where id = pg_temp.g(31);
select pg_temp.mk(311, 31, 'on_sick_leave', 'acknowledged', jsonb_build_object('applied_to_status', true, 'prior_status', 'on_duty'));
update public.guard_movement_reports set movement_type = 'assignment_order' where id = pg_temp.m(311);
update public.employees set status = 'on_duty', detachment_id = pg_temp.d1() where id = pg_temp.g(31);
set local role authenticated;
select pg_temp.as_user(2);

-- R2-B2: catches an undo reported as done after the episode it proved was edited (the reopen UPDATE matched by id alone and wiped the corrected end date and exit reason)
select is(pg_temp.try(format('select count(*) from public.bulk_undo_guard_movement_rows(%L::uuid[], %L::uuid[])', array[pg_temp.m(280)], array[null::uuid])), 'P0002|bulk undo: the episode to reopen is gone',
          'a proven episode that no longer matches the proof raises at the reopen (catches the undo going through on an episode edited since it was proved)');
select is(pg_temp.est(28) || '|' || (select count(*)::int from public.guard_movement_reports where id = pg_temp.m(280)) || '|' || pg_temp.qs($$select exit_reason || '|' || end_date::text from public.employee_employment_episodes where id = 'f4f4f4f4-0000-4000-8000-000000000028'$$),
          'resigned|1|resigned|2026-12-02', 'and the whole undo rolled back: the guard is still resigned, the movement is still there, the episode keeps its exit');

-- R2-B3: catches an approval written straight to review_status leaving a NULL stamp (the close then reads it as an approval from before the stamp and accepts an order applied before the approval)
select pg_temp.lk(pg_temp.try($q$update public.guard_movement_reports set review_status = 'approved_back_to_duty' where id in ('b5b5b5b5-0000-4000-8000-000000000290', 'b5b5b5b5-0000-4000-8000-000000000291') returning id::text$q$), '42501|permission denied for table guard_movement_reports%', 'deny, PR 8: a Deployment editor''s direct pending / flagged -> approved_back_to_duty update is refused (42501)');
select is((select count(*)::int from public.guard_movement_reports r where r.id in (pg_temp.m(290), pg_temp.m(291)) and r.review_status in ('pending', 'flagged') and r.rbtd_approved_seq is null), 2, 'and both requests are unchanged');
-- the stamp trigger still stamps whoever writes the approval (the owner path: a definer function, a service_role write, a repair)
reset role;
update public.guard_movement_reports set review_status = 'approved_back_to_duty' where id = pg_temp.m(290);
update public.guard_movement_reports set review_status = 'approved_back_to_duty' where id = pg_temp.m(291);
set local role authenticated;
select pg_temp.as_user(2);
select is((select count(*)::int from public.guard_movement_reports r where r.id in (pg_temp.m(290), pg_temp.m(291)) and r.review_status = 'approved_back_to_duty' and r.rbtd_approved_seq is not null), 2,
          'deny: a direct pending / flagged -> approved_back_to_duty update (owner path since PR 8) is stamped, never left NULL');
-- the allow side is the gm_review_movement approval of request 100 above ("the approval takes its sequence stamp")

-- R2-B4: catches a request closed by a record that was applied as a leave and retyped to an assignment order afterwards, once HR has put the guard back on duty at the same store (the status and store checks alone pass it)
insert into t_w values ('r2b4a', pg_temp.world());
select pg_temp.lk(pg_temp.call(2, 'gm_review_movement', jsonb_build_object('id', pg_temp.m(310), 'from', 'approved_back_to_duty', 'to_status', 'back_to_duty', 'resulting_movement_id', pg_temp.m(311))), '22023|bad_link%',
            'deny: an order the apply-time audit shows as a sick leave cannot close the request, even with the guard on_duty at its store');
insert into t_w values ('r2b4b', pg_temp.world());
select is((select v from t_w where k = 'r2b4b'), (select v from t_w where k = 'r2b4a'), 'and nothing was written: the request stays approved and unlinked, the guard and the audit rows unchanged');
-- the allow side is the fresh order that closes request 70 above ("the fresh order closes its request")

-- ---- round 3 (R3-B1 / R3-B2) ------------------------------------------------------------------------------------------------------------------------------
reset role;
-- R3-B1: guard 32 has an eligible applied order; a request already approved is then INSERTED directly (no stamp written by the caller). PR 8: a session can no longer do that, so the insert is the owner's (the stamp trigger must still stamp it)
select pg_temp.mk(320, 32, 'assignment_order', 'acknowledged', jsonb_build_object('applied_to_status', true, 'prior_status', 'on_duty'));
select pg_temp.mk(321, 32, 'request_back_to_duty', 'approved_back_to_duty');
-- R3-B2: guard 33's request is approved first, then its order is applied; the audit then shows an edit of the order's store and its restore whose changed_at (the editing transaction's START) sorts BEFORE the apply row
select pg_temp.mk(330, 33, 'request_back_to_duty', 'approved_back_to_duty', jsonb_build_object('prior_status', 'on_sick_leave'));
select pg_temp.mk(331, 33, 'assignment_order', 'acknowledged', jsonb_build_object('applied_to_status', true, 'prior_status', 'on_duty'));
insert into public.guard_movement_audit (movement_id, op, old_row, new_row, changed_fields, changed_at)
  select r.id, 'update', to_jsonb(r) || jsonb_build_object('detachment_id', null), to_jsonb(r), array['detachment_id'], now() - interval '2 hours' from public.guard_movement_reports r where r.id = pg_temp.m(331)
  union all
  select r.id, 'update', to_jsonb(r), to_jsonb(r) || jsonb_build_object('detachment_id', null), array['detachment_id'], now() - interval '1 hour' from public.guard_movement_reports r where r.id = pg_temp.m(331);
set local role authenticated;
select pg_temp.as_user(2);

-- R3-B1: catches an approved request inserted directly with a NULL stamp (the close reads NULL as "approved before the stamp existed" and accepts an order applied before the approval)
select pg_temp.lk(pg_temp.try($q$select pg_temp.mk(323, 32, 'request_back_to_duty', 'approved_back_to_duty')$q$), '42501|permission denied for table guard_movement_reports%', 'deny, PR 8: a session''s direct insert of an already-approved request is refused (42501)');
select ok((select r.rbtd_approved_seq is not null and r.rbtd_approved_seq > o.applied_seq from public.guard_movement_reports r, public.guard_movement_reports o where r.id = pg_temp.m(321) and o.id = pg_temp.m(320)),
          'deny: a request inserted already approved (owner path since PR 8) takes a stamp after the existing order was applied, never NULL');
select pg_temp.lk(pg_temp.call(2, 'gm_review_movement', jsonb_build_object('id', pg_temp.m(321), 'from', 'approved_back_to_duty', 'to_status', 'back_to_duty', 'resulting_movement_id', pg_temp.m(320))), '22023|bad_link%',
            'deny: an order applied before that directly inserted approval cannot close it');
select pg_temp.lk(pg_temp.try($q$select pg_temp.mk(322, 34, 'request_back_to_duty', 'approved_back_to_duty', '{"rbtd_approved_seq": 5}')$q$), '42501|permission denied for table guard_movement_reports%',
            'and a stamp carried on an insert is still refused for the session (PR 8: by the missing INSERT privilege)');

-- R3-B2: catches an edit-and-restore of the order's store by a transaction that began before the apply (its audit rows sort before the apply row, the snapshot comparison passes after the restore)
select pg_temp.lk(pg_temp.call(2, 'gm_review_movement', jsonb_build_object('id', pg_temp.m(330), 'from', 'approved_back_to_duty', 'to_status', 'back_to_duty', 'resulting_movement_id', pg_temp.m(331))), '22023|bad_link%',
            'deny: an order with audit rows showing an edit of its store under the current applied_seq cannot close the request, whatever their changed_at');

-- ---- round 4 (R4-B1) --------------------------------------------------------------------------------------------------------------------------------------
reset role;
-- guard 35: an eligible applied order (350), then a needs_review request (351); guard 36: a cancelled request (360); guard 37: a request approved, walked back to back_to_duty (370) with its stamp
select pg_temp.mk(350, 35, 'assignment_order', 'acknowledged', jsonb_build_object('applied_to_status', true, 'prior_status', 'on_duty'));
select pg_temp.mk(351, 35, 'request_back_to_duty', 'needs_review');
select pg_temp.mk(360, 36, 'request_back_to_duty', 'cancelled');
select pg_temp.mk(370, 37, 'request_back_to_duty', 'approved_back_to_duty', jsonb_build_object('prior_status', 'on_sick_leave'));
insert into t_w values ('r4stamp', pg_temp.qs($$select r.rbtd_approved_seq::text from public.guard_movement_reports r where r.id = 'b5b5b5b5-0000-4000-8000-000000000370'$$));
update public.guard_movement_reports set review_status = 'back_to_duty' where id = pg_temp.m(370);
set local role authenticated;
select pg_temp.as_user(2);

-- R4-B1: catches an approval written straight to review_status from needs_review / cancelled leaving a NULL stamp (the close reads NULL as "approved before the stamp existed" and accepts an order applied before the approval)
select pg_temp.lk(pg_temp.try($q$update public.guard_movement_reports set review_status = 'approved_back_to_duty' where id in ('b5b5b5b5-0000-4000-8000-000000000351', 'b5b5b5b5-0000-4000-8000-000000000360') returning id::text$q$), '42501|permission denied for table guard_movement_reports%', 'deny, PR 8: a direct needs_review / cancelled -> approved_back_to_duty update by a session is refused (42501)');
select is((select count(*)::int from public.guard_movement_reports r where r.id in (pg_temp.m(351), pg_temp.m(360)) and r.review_status in ('needs_review', 'cancelled')), 2, 'and both requests are unchanged');
reset role;
update public.guard_movement_reports set review_status = 'approved_back_to_duty' where id in (pg_temp.m(351), pg_temp.m(360));
set local role authenticated;
select pg_temp.as_user(2);
select ok((select count(*) = 2 and bool_and(r.rbtd_approved_seq is not null) from public.guard_movement_reports r where r.id in (pg_temp.m(351), pg_temp.m(360))),
          'deny: a direct needs_review / cancelled -> approved_back_to_duty update (owner path since PR 8) is stamped, never left NULL');
select pg_temp.lk(pg_temp.call(2, 'gm_review_movement', jsonb_build_object('id', pg_temp.m(351), 'from', 'approved_back_to_duty', 'to_status', 'back_to_duty', 'resulting_movement_id', pg_temp.m(350))), '22023|bad_link%',
            'deny: an order applied before that directly written approval cannot close it');
-- allow side: a genuine walk-back from back_to_duty keeps the stamp it already carries (catches a re-stamp that moves the approval after orders it legitimately preceded)
reset role;
update public.guard_movement_reports set review_status = 'approved_back_to_duty' where id = pg_temp.m(370);
set local role authenticated;
select pg_temp.as_user(2);
select is((select r.rbtd_approved_seq::text from public.guard_movement_reports r where r.id = pg_temp.m(370)), (select v from t_w where k = 'r4stamp'), 'allow: the walk-back from back_to_duty keeps its original stamp');

-- ---- #215: "edited after apply" is decided by the applied_seq the audit rows carry, never by their changed_at ------------------------------------------------
reset role;
insert into public.employees (id, employee_type, status, detachment_id) select pg_temp.g(n), 'guard', 'on_sick_leave', pg_temp.d1() from generate_series(41, 42) n;
select pg_temp.mk(n * 10, n, 'on_sick_leave', 'acknowledged', jsonb_build_object('applied_to_status', true, 'prior_status', 'on_vacation_leave')) from generate_series(41, 42) n;
-- 41: an edit of the type under the CURRENT applied_seq whose audit time (the editing transaction's START) sorts before the apply
insert into public.guard_movement_audit (movement_id, op, old_row, new_row, changed_fields, changed_at)
  select r.id, 'update', to_jsonb(r), to_jsonb(r) || jsonb_build_object('movement_type', 'on_vacation_leave'), array['movement_type'], now() - interval '3 hours' from public.guard_movement_reports r where r.id = pg_temp.m(410);
-- 42: an edit left from a PREVIOUS apply cycle (older applied_seq) whose audit time sorts after the apply
insert into public.guard_movement_audit (movement_id, op, old_row, new_row, changed_fields, changed_at)
  select r.id, 'update', jsonb_set(to_jsonb(r), '{applied_seq}', to_jsonb(r.applied_seq - 1)),
         jsonb_set(to_jsonb(r), '{applied_seq}', to_jsonb(r.applied_seq - 1)) || jsonb_build_object('movement_type', 'on_vacation_leave'), array['movement_type'], now() + interval '1 hour' from public.guard_movement_reports r where r.id = pg_temp.m(420);
set local role authenticated;
select pg_temp.as_user(2);
-- catches a real revert of a record edited after it applied whose audit row sorts before the apply row (the guard would be put back from a record that no longer says what was applied)
select pg_temp.lk(pg_temp.call(2, 'gm_revert_movement', pg_temp.rp(410, 'acknowledged', 'cancelled')), '%"reason": "record_edited"%', 'deny: an edit under the current applied_seq is record_edited whatever its audit time (changed_at before the apply)');
select is(pg_temp.est(41) || '|' || (select r.review_status from public.guard_movement_reports r where r.id = pg_temp.m(410)), 'on_sick_leave|acknowledged', 'and nothing was written');
-- catches an old application's edit blocking the real revert of the re-applied record for ever
select is(pg_temp.call(2, 'gm_revert_movement', pg_temp.rp(420, 'acknowledged', 'cancelled')) like '%"status": "committed"%', true, 'allow: an edit that carries an older applied_seq is not an edit of this application, the revert commits');

select * from finish();
rollback;
