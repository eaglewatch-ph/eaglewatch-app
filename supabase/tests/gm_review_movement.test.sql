-- #2900 PR 2 (migration 20270125100000_gm_review_movement.sql) and PR 2b (20270126120100_gm_review_movement_duplicate_park.sql, the duplicate park): gm_review_movement, the DEFINER entry point for every forward (non-reverting) movement transition.
-- Real session roles (`set local role` + request.jwt.claims). Run by `supabase test db`. Each case names the production failure it catches. Synthetic fixtures only; everything rolls back.
-- Phase 1 is every refusal and conflict (nothing may be written: one snapshot before and after); phase 2 is the successful transitions and the AO -> back-to-duty lifecycle.
begin;
-- #2900 PR 3 file B made the movement core owner-only: this test drives the core's own behaviour through an owner-run shim (a pg_temp function owned by the test runner), the way the DEFINER entry points reach it.
create function pg_temp.core_ct(p jsonb) returns jsonb language sql security definer as $shim$ select public.gm_commit_transition(p) $shim$;
create function pg_temp.core_cr(p jsonb) returns jsonb language sql security definer as $shim$ select public.gm_commit_revert_checked(p) $shim$;
create function pg_temp.core_au(a uuid, b text, c jsonb) returns integer language sql security definer as $shim$ select public.gm_apply_update(a, b, c) $shim$;
create extension if not exists pgtap with schema extensions;
select no_plan();

-- ---- users: 2 Deployment editor, 3 read-only-Deployment admin, 4 ACTIVE supervisor with a leftover unrestricted Deployment classification, 5 INACTIVE admin
insert into auth.users (id, email, aud, role) select ('b2b2b2b2-0000-4000-8000-0000000000a' || n)::uuid, 'pgtap-grm' || n || '@pgtap.invalid', 'authenticated', 'authenticated' from generate_series(2, 5) n;
insert into public.admin_section_restrictions (classification, section_key, restricted_action) values ('accounting', 'deployment', 'write') on conflict do nothing;
update public.profiles set roles = array['admin'], admin_classifications = array['deployment'], status = 'active' where id = 'b2b2b2b2-0000-4000-8000-0000000000a2';
update public.profiles set roles = array['admin'], admin_classifications = array['accounting'], status = 'active' where id = 'b2b2b2b2-0000-4000-8000-0000000000a3';
update public.profiles set roles = array['supervisor'], admin_classifications = array['deployment'], status = 'active' where id = 'b2b2b2b2-0000-4000-8000-0000000000a4';
update public.profiles set roles = array['admin'], admin_classifications = array['deployment'], status = 'inactive' where id = 'b2b2b2b2-0000-4000-8000-0000000000a5';

insert into public.clients (id, name) values ('c3c3c3c3-0000-4000-8000-000000000001', 'pgTAP GRM Client');
insert into public.detachments (id, name, area, city, client_id, start_date) values
  ('d3d3d3d3-0000-4000-8000-000000000001', 'pgTAP GRM D1', 'NCR', 'Pgtap City', 'c3c3c3c3-0000-4000-8000-000000000001', '2025-01-01'),
  ('d3d3d3d3-0000-4000-8000-000000000002', 'pgTAP GRM D2', 'NCR', 'Pgtap City', 'c3c3c3c3-0000-4000-8000-000000000001', '2025-01-01');
insert into public.detachments (id, name, area, city, client_id, start_date, status, end_date)
  values ('d3d3d3d3-0000-4000-8000-000000000003', 'pgTAP GRM Closed', 'NCR', 'Pgtap City', 'c3c3c3c3-0000-4000-8000-000000000001', '2025-01-01', 'terminated', '2026-10-31');

create function pg_temp.g(n int) returns uuid language sql immutable as $f$ select ('e3e3e3e3-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid $f$;
create function pg_temp.m(n int) returns uuid language sql immutable as $f$ select ('b3b3b3b3-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid $f$;
create function pg_temp.d(n int) returns uuid language sql immutable as $f$ select ('d3d3d3d3-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid $f$;
create function pg_temp.uid(n int) returns uuid language sql immutable as $f$ select ('b2b2b2b2-0000-4000-8000-0000000000a' || n)::uuid $f$;
create function pg_temp.as_user(n int) returns void language sql as $f$ select set_config('request.jwt.claims', '{"sub":"b2b2b2b2-0000-4000-8000-0000000000a' || n || '","role":"authenticated"}', true) $f$;
-- run a statement that returns one value: its text, or 'SQLSTATE|message' (the failed statement's own writes roll back)
create function pg_temp.try(p_sql text) returns text language plpgsql as $f$
declare r text;
begin execute p_sql into r; return coalesce(r, 'null'); exception when others then return sqlstate || '|' || sqlerrm; end $f$;
create function pg_temp.rv(p_user int, p jsonb) returns text language plpgsql as $f$
begin perform pg_temp.as_user(p_user); return pg_temp.try(format('select public.gm_review_movement(%L)::text', p)); end $f$;
-- a review payload: the movement n moves p_from -> p_to, plus extra keys
create function pg_temp.pl(n int, p_from text, p_to text, p_extra jsonb default '{}') returns jsonb language sql as $f$
  select jsonb_build_object('id', pg_temp.m(n), 'from', p_from, 'to_status', p_to) || p_extra $f$;
-- a movement row for guard p_guard (extra columns as jsonb; only the keys given are inserted, the rest take their defaults)
create function pg_temp.mk(n int, p_guard int, p_type text, p_review text, p_extra jsonb default '{}') returns void language plpgsql as $f$
declare
  j jsonb := jsonb_build_object('id', pg_temp.m(n), 'guard_id', pg_temp.g(p_guard), 'detachment_id', pg_temp.d(1), 'movement_type', p_type, 'effective_date', '2026-12-01',
                                'review_status', p_review, 'submitted_by', pg_temp.uid(2), 'applied_to_status', false) || p_extra;
  cols text := (select string_agg(quote_ident(k), ', ') from jsonb_object_keys(j) k);
begin
  execute format('insert into public.guard_movement_reports (%s) select %s from jsonb_populate_record(null::public.guard_movement_reports, %L)', cols, cols, j);
end $f$;
create function pg_temp.mrow(n int) returns jsonb language sql as $f$ select to_jsonb(r) from public.guard_movement_reports r where r.id = pg_temp.m(n) $f$;
create function pg_temp.emp(n int) returns text language sql as $f$ select e.status || '|' || coalesce(e.detachment_id::text, '-') from public.employees e where e.id = pg_temp.g(n) $f$;
-- every fixture movement, guard and audit row, byte for byte
create function pg_temp.world() returns text language sql as $f$
  select md5(coalesce((select string_agg(to_jsonb(r)::text, '|' order by r.id) from public.guard_movement_reports r where r.id::text like 'b3b3b3b3%'), '')
          || coalesce((select string_agg(to_jsonb(e)::text, '|' order by e.id) from public.employees e where e.id::text like 'e3e3e3e3%'), '')
          || (select count(*) from public.guard_movement_transition_audit a where a.movement_id::text like 'b3b3b3b3%')::text) $f$;
create temp table t_r(k text primary key, v text);
grant all on t_r to authenticated;
create temp table t_w(k text primary key, v text);
grant all on t_w to authenticated;

-- ---- guards 1-63: on duty at D1 unless stated; movements by number
insert into public.employees (id, employee_type, status, detachment_id) select pg_temp.g(n), 'guard', 'on_duty', pg_temp.d(1) from generate_series(1, 78) n;
update public.employees set status = 'on_vacation_leave' where id in (pg_temp.g(1), pg_temp.g(12), pg_temp.g(30));
update public.employees set status = 'on_sick_leave' where id in (pg_temp.g(15), pg_temp.g(22));
-- phase 1 rows (refusals / conflicts)
select pg_temp.mk(1, 1, 'assignment_order', 'pending', jsonb_build_object('detachment_id', pg_temp.d(2)));                 -- AO to D2 (also phase 2)
select pg_temp.mk(2, 2, 'on_duty_borrowed', 'pending', jsonb_build_object('borrowed_to_detachment_id', pg_temp.d(2)));    -- loan to D2 (phase 2)
select pg_temp.mk(3, 3, 'on_sick_leave', 'pending');                                                                      -- status-only apply (phase 2)
select pg_temp.mk(4, 4, 'on_sick_leave', 'pending');                                                                       -- stale expected_status
select pg_temp.mk(5, 5, 'on_sick_leave', 'pending');                                                                       -- stale from
select pg_temp.mk(6, 6, 'on_sick_leave', 'pending', jsonb_build_object('applied_to_status', true, 'prior_status', 'on_duty')); -- already applied
select pg_temp.mk(7, 7, 'assignment_order', 'pending', jsonb_build_object('detachment_id', pg_temp.d(3)));                -- AO to a CLOSED store
select pg_temp.mk(11, 11, 'on_sick_leave', 'needs_review');                                                                -- needs_review -> pending (phase 2)
select pg_temp.mk(15, 15, 'on_sick_leave', 'flagged', jsonb_build_object('applied_to_status', true, 'prior_status', 'on_duty'));          -- APPLIED flagged
select pg_temp.mk(16, 16, 'on_sick_leave', 'acknowledged', jsonb_build_object('applied_to_status', true, 'prior_status', 'on_duty'));    -- APPLIED acknowledged
select pg_temp.mk(17, 17, 'on_sick_leave', 'flagged');                                                                      -- LEGACY flagged, never applied (phase 2)
select pg_temp.mk(23, 23, 'on_sick_leave', 'pending');                                                                      -- an edge the machine does not have
select pg_temp.mk(60, 60, 'on_sick_leave', 'pending');                                                                      -- rights: apply
select pg_temp.mk(61, 61, 'request_back_to_duty', 'pending');                                                               -- rights: approve
select pg_temp.mk(62, 62, 'on_sick_leave', 'pending');                                                                      -- rights: cancel
select pg_temp.mk(63, 63, 'request_back_to_duty', 'approved_back_to_duty', jsonb_build_object('prior_status', 'on_duty'));-- rights: close with a link
-- the link fixtures: RBTD 31 (approved) of guard 31, AOs of guard 31 (good 50, pending 42, already linked 43, not an order 45) and of guard 32 (41)
select pg_temp.mk(31, 31, 'request_back_to_duty', 'approved_back_to_duty', jsonb_build_object('prior_status', 'on_duty'));
select pg_temp.mk(41, 32, 'assignment_order', 'acknowledged', jsonb_build_object('applied_to_status', true, 'prior_status', 'on_duty'));
select pg_temp.mk(42, 31, 'assignment_order', 'pending');
select pg_temp.mk(43, 31, 'assignment_order', 'acknowledged', jsonb_build_object('applied_to_status', true, 'prior_status', 'on_duty'));
select pg_temp.mk(44, 31, 'request_back_to_duty', 'back_to_duty', jsonb_build_object('resulting_movement_id', pg_temp.m(43)));   -- an older, closed request already pointing at AO 43
select pg_temp.mk(45, 31, 'on_sick_leave', 'acknowledged', jsonb_build_object('applied_to_status', true, 'prior_status', 'on_duty'));
select pg_temp.mk(50, 31, 'assignment_order', 'acknowledged', jsonb_build_object('applied_to_status', true, 'prior_status', 'on_duty'));
select pg_temp.mk(48, 33, 'assignment_order', 'acknowledged', jsonb_build_object('applied_to_status', true, 'prior_status', 'on_duty'));
select pg_temp.mk(47, 33, 'request_back_to_duty', 'approved_back_to_duty', jsonb_build_object('prior_status', 'on_duty', 'resulting_movement_id', pg_temp.m(48)));  -- already linked
select pg_temp.mk(49, 33, 'assignment_order', 'acknowledged', jsonb_build_object('applied_to_status', true, 'prior_status', 'on_duty'));
-- round 1 fixtures: 64 retype/re-destination race, 65-66 closed request + its applied order, 69-70 applied RBTDs, 71 discipline RBTD, 72 withdraw
select pg_temp.mk(64, 64, 'on_sick_leave', 'pending');
select pg_temp.mk(66, 65, 'assignment_order', 'acknowledged', jsonb_build_object('applied_to_status', true, 'prior_status', 'on_duty'));
select pg_temp.mk(65, 65, 'request_back_to_duty', 'back_to_duty', jsonb_build_object('prior_status', 'on_duty', 'resulting_movement_id', pg_temp.m(66)));
select pg_temp.mk(69, 69, 'request_back_to_duty', 'flagged', jsonb_build_object('applied_to_status', true, 'prior_status', 'on_duty'));
select pg_temp.mk(70, 70, 'request_back_to_duty', 'approved_back_to_duty', jsonb_build_object('applied_to_status', true, 'prior_status', 'on_duty'));
select pg_temp.mk(71, 71, 'request_back_to_duty', 'pending', jsonb_build_object('rbtd_is_discipline_case', true));
select pg_temp.mk(72, 72, 'on_sick_leave', 'pending');
-- the resolve path: guard 77 = a report parked behind its live original (the funnel's gm_commit_transition park leaves duplicate_of set); the reviewer accepts it here
select pg_temp.mk(79, 77, 'on_sick_leave', 'acknowledged', jsonb_build_object('applied_to_status', true, 'prior_status', 'on_duty'));
select pg_temp.mk(80, 77, 'on_sick_leave', 'needs_review', jsonb_build_object('duplicate_of', pg_temp.m(79)));
insert into t_w values ('w0', pg_temp.world());

-- ============================================================================================================
-- shape and grants
-- ============================================================================================================
select has_function('public', 'gm_review_movement', array['jsonb'], 'the RPC exists');
select is((select count(*)::int from pg_proc where proname = 'gm_review_movement' and pronamespace = 'public'::regnamespace), 1, 'exactly one overload');
-- catches: an INVOKER body (the caller would again name the guard status, store and actor) or a missing search_path / lock_timeout pin (h33)
select is((select prosecdef from pg_proc where oid = 'public.gm_review_movement(jsonb)'::regprocedure), true, 'it is SECURITY DEFINER');
select ok((select 'search_path=public, pg_temp' = any (p.proconfig) and 'lock_timeout=5s' = any (p.proconfig) from pg_proc p where p.oid = 'public.gm_review_movement(jsonb)'::regprocedure), 'search_path and lock_timeout are pinned');
select is((select array_agg(distinct pg_get_userbyid(a.grantee)::text order by pg_get_userbyid(a.grantee)::text) from pg_proc p, aclexplode(p.proacl) a where p.oid = 'public.gm_review_movement(jsonb)'::regprocedure),
          array['authenticated', 'postgres'], 'the ACL is exactly the owner and authenticated (no PUBLIC, anon or service_role)');
-- catches: a gate that is not the first statement (a lock or a read taken before the right is known) and a lock order that is not guard-then-movement (plan 3.7)
create function pg_temp.code() returns text language sql as $f$ select regexp_replace(pg_get_functiondef('public.gm_review_movement(jsonb)'::regprocedure), '--[^\n]*', '', 'g') $f$;
select ok(position('_gm_require' in pg_temp.code()) > 0 and position('_gm_require' in pg_temp.code()) < regexp_instr(pg_temp.code(), 'FROM public\.guard_movement_reports'), 'the Deployment gate comes before the first read or lock');
select ok(regexp_instr(pg_temp.code(), 'FROM public\.employees[^;]*FOR UPDATE') > 0
          and regexp_instr(pg_temp.code(), 'FROM public\.employees[^;]*FOR UPDATE') < regexp_instr(pg_temp.code(), 'FROM public\.guard_movement_reports[^;]*FOR UPDATE'), 'lock order: the guard is locked before any movement');
select ok(pg_temp.code() ~ 'v_payload := jsonb_build_object' and pg_temp.code() ~ 'v_ret := public\.gm_commit_transition\(v_payload\)' and pg_temp.code() ~ 'RETURN v_ret;', 'the reply is the core''s own, returned unchanged (PR 3 stamps the approval sequence after the commit, then returns v_ret; only the one-open-request retry of the order-cancel walk-back adds linked = skipped)');
-- the allowlist, both ways: a key that the page sends is never refused as a key, a key outside the list always is (the vitest pins the sent keys to this same list)
set local role authenticated;
select is((select array_agg(k order by k) from unnest(array['id', 'from', 'to_status', 'expected_status', 'expected_detachment_id', 'expected_movement_type', 'expected_movement_guard_id', 'expected_movement_detachment_id',
                                                         'expected_movement_borrowed_to_detachment_id', 'unassign_if_store_closed', 'licence_override_reason', 'reason',
                                                         'expected_movement_effective_date', 'reviewer_notes', 'duplicate_of', 'resulting_movement_id']) k
            where pg_temp.rv(2, jsonb_build_object(k, null)) like '%is not allowed%'), null, 'every allowlisted key passes the key loop');
select is((select count(*)::int from unnest(array['update', 'employee', 'audit', 'linked', 'status', 'detachment_id', 'actor_id', 'actor_role', 'reviewer_id', 'cancelled_by', 'withdrawn_by', 'prior_status',
                                                'prior_detachment_id', 'applied_to_status', 'reviewed_at', 'cancelled_at', 'check_only', 'expected_movement', 'record_only']) k
            where pg_temp.rv(2, jsonb_build_object(k, null)) = '22023|gm_review_movement: key "' || k || '" is not allowed'), 19, 'every other key (status, store, actor, role, stamps, the legacy objects) is 22023 naming the key (resulting_movement_id joined the allowlist in PR 3 for the one close edge)');

-- ============================================================================================================
-- PHASE 1: refusals and conflicts. Nothing may change.
-- ============================================================================================================
-- RIGHTS, one case per edge class (catches a gate that checks the admin tier or the classification alone, G1). Message and SQLSTATE come from the shared gate.
create function pg_temp.edges() returns jsonb language sql as $f$ select jsonb_build_array(
  pg_temp.pl(60, 'pending', 'acknowledged'),
  pg_temp.pl(60, 'pending', 'flagged', jsonb_build_object('reason', 'x')),
  pg_temp.pl(61, 'pending', 'approved_back_to_duty', jsonb_build_object('reason', 'x')),
  pg_temp.pl(62, 'pending', 'cancelled', jsonb_build_object('reason', 'x')),
  pg_temp.pl(63, 'approved_back_to_duty', 'back_to_duty', jsonb_build_object('resulting_movement_id', pg_temp.m(50)))) $f$;
select is((select array_agg(pg_temp.rv(3, e) order by i) from jsonb_array_elements(pg_temp.edges()) with ordinality t(e, i)),
          array_fill('42501|Deployment edit access required'::text, array[5]), 'a read-only-Deployment admin is refused on apply, flag, approve, cancel and close (5 edge classes)') ;
select is((select array_agg(pg_temp.rv(4, e) order by i) from jsonb_array_elements(pg_temp.edges()) with ordinality t(e, i)),
          array_fill('42501|Admin access required'::text, array[5]), 'an ACTIVE supervisor with an unrestricted Deployment classification is refused on every edge class (a gate that read only the classification would pass)');
select is(pg_temp.rv(5, pg_temp.pl(60, 'pending', 'acknowledged')), '42501|Not signed in or the account is not active', 'an inactive admin is refused');
select set_config('request.jwt.claims', '{"role":"authenticated"}', true);
select is(pg_temp.try($$ select public.gm_review_movement('{}'::jsonb)::text $$), '42501|Not signed in or the account is not active', 'claims with no sub are refused');
reset role;
select is(has_function_privilege('anon', 'public.gm_review_movement(jsonb)', 'EXECUTE') or has_function_privilege('service_role', 'public.gm_review_movement(jsonb)', 'EXECUTE'), false, 'anon and service_role have no EXECUTE');
set local role authenticated;

-- FORGED KEYS (catches a body that takes the guard status / store / actor from the caller: the very hole this function closes)
select is(pg_temp.rv(2, pg_temp.pl(60, 'pending', 'acknowledged', jsonb_build_object('employee', jsonb_build_object('id', pg_temp.g(60), 'status', 'resigned')))), '22023|gm_review_movement: key "employee" is not allowed', 'a forged employee object is refused');
select is(pg_temp.rv(2, pg_temp.pl(60, 'pending', 'acknowledged', jsonb_build_object('status', 'resigned'))), '22023|gm_review_movement: key "status" is not allowed', 'a forged guard status key is refused');
select is(pg_temp.rv(2, pg_temp.pl(60, 'pending', 'acknowledged', jsonb_build_object('detachment_id', pg_temp.d(2)))), '22023|gm_review_movement: key "detachment_id" is not allowed', 'a forged store key is refused');
select is(pg_temp.rv(2, pg_temp.pl(60, 'pending', 'acknowledged', jsonb_build_object('actor_id', pg_temp.uid(3)))), '22023|gm_review_movement: key "actor_id" is not allowed', 'a forged actor key is refused');
select is(pg_temp.rv(2, pg_temp.pl(60, 'pending', 'acknowledged', jsonb_build_object('update', jsonb_build_object('reviewer_id', pg_temp.uid(3))))), '22023|gm_review_movement: key "update" is not allowed', 'a forged update object is refused');
select is(pg_temp.rv(2, pg_temp.pl(62, 'pending', 'cancelled', jsonb_build_object('cancelled_by', pg_temp.uid(3)))), '22023|gm_review_movement: key "cancelled_by" is not allowed', 'a forged cancelled_by is refused');
select is(left(pg_temp.rv(2, pg_temp.pl(60, 'pending', 'acknowledged', jsonb_build_object('reason', 5))), 5), '22023', 'a value of the wrong type is refused');

-- STATE, ROUTING, LINK (each names the failure it catches)
-- catches: a page that read the guard before another admin moved it applying anyway (the apply would snapshot a state nobody saw)
select is(pg_temp.rv(2, pg_temp.pl(4, 'pending', 'acknowledged', jsonb_build_object('expected_status', 'on_vacation_leave'))),
          jsonb_build_object('status', 'conflict', 'reason', 'guard_status', 'current_status', 'on_duty', 'current_detachment_id', pg_temp.d(1))::text, 'a stale expected_status is the core''s conflict / guard_status reply');
select is(pg_temp.rv(2, pg_temp.pl(4, 'pending', 'acknowledged', jsonb_build_object('expected_detachment_id', pg_temp.d(2))))::jsonb ->> 'reason', 'guard_status', 'a stale expected_detachment_id is a conflict too');
select is(pg_temp.rv(2, pg_temp.pl(4, 'pending', 'acknowledged', jsonb_build_object('expected_detachment_id', null)))::jsonb ->> 'reason', 'guard_status', 'a JSON null expected store must match a guard with no store (the guard has one)');
select is(pg_temp.rv(2, pg_temp.pl(5, 'needs_review', 'acknowledged')), '{"status": "conflict"}', 'a stale `from` (the page read needs_review, the row is pending) is the plain conflict');
select is(pg_temp.rv(2, jsonb_build_object('id', 'b3b3b3b3-0000-4000-8000-0000000000ff', 'from', 'pending', 'to_status', 'acknowledged')), '{"status": "conflict"}', 'an unknown movement is the plain conflict');
-- catches: a movement applied twice (a second snapshot would overwrite prior_* with the guard''s already-applied state)
select is(pg_temp.rv(2, pg_temp.pl(6, 'pending', 'acknowledged')), '22023|already_applied', 'an applying edge on a row that is already applied is refused (already_applied)');
-- catches: an applied row reverted through the forward entry (the guard must be restored checked, in the revert entry, with the snapshot cleared together)
select is(pg_temp.rv(2, pg_temp.pl(15, 'flagged', 'pending')), '22023|use_revert', 'an APPLIED flagged row sent flagged -> pending is refused (use_revert)');
select is(pg_temp.rv(2, pg_temp.pl(16, 'acknowledged', 'cancelled', jsonb_build_object('reason', 'x'))), '22023|use_revert', 'an applied acknowledged row sent acknowledged -> cancelled is refused (use_revert)');
select is(pg_temp.rv(2, pg_temp.pl(16, 'acknowledged', 'pending')), '22023|use_revert', 'an applied acknowledged row sent acknowledged -> pending is refused (use_revert)');
select is(left(pg_temp.rv(2, pg_temp.pl(23, 'pending', 'back_to_duty')), 5), '22023', 'an edge the state machine does not have (pending -> back_to_duty) is refused');
select is(pg_temp.rv(2, pg_temp.pl(7, 'pending', 'acknowledged'))::jsonb ->> 'reason', 'store_closed', 'the core''s closed-store refusal is reused: an order to a terminated store is a conflict / store_closed reply');
-- catches a park committed with no original named (a pending report moved to needs_review with duplicate_of null would sit in the parked list pointing at nothing)
select is(pg_temp.rv(2, pg_temp.pl(64, 'pending', 'needs_review')), '22023|gm_review_movement: parking a movement in needs_review needs duplicate_of', 'pending -> needs_review without duplicate_of is refused 22023');
-- catches duplicate_of accepted on an edge that is not the park (it would write a duplicate link onto a row that is being applied, flagged or revived)
select is(pg_temp.rv(2, pg_temp.pl(64, 'pending', 'acknowledged', jsonb_build_object('duplicate_of', pg_temp.m(1)))), '22023|gm_review_movement: duplicate_of is only for pending -> needs_review', 'duplicate_of on pending -> acknowledged is refused 22023');
select is(pg_temp.rv(2, pg_temp.pl(11, 'needs_review', 'pending', jsonb_build_object('duplicate_of', pg_temp.m(1)))), '22023|gm_review_movement: duplicate_of is only for pending -> needs_review', 'duplicate_of on needs_review -> pending is refused 22023');
-- #2900 PR 3 (#3336, file A3): the request close is taken here, decided under the guard lock. catches a close that names no order (or a stale one) being accepted: the request would be closed with no link, or one the guard has since moved past (the happy path and the stale cases are in gm_revert_movement.test.sql)
select is(pg_temp.rv(2, pg_temp.pl(31, 'approved_back_to_duty', 'back_to_duty')), '22023|bad_link', 'closing an approved back-to-duty request without its order is refused bad_link (22023); it no longer stays on gm_commit_transition');
-- R1-B1 (catches a report retyped or re-destinated between the page's read and the lock being approved as the new type / store: the page's pre-checks and effects were for the old one)
select is(pg_temp.rv(2, pg_temp.pl(64, 'pending', 'acknowledged', jsonb_build_object('expected_movement_type', 'on_vacation_leave'))), '{"status": "conflict"}', 'a retyped report (expected type differs) is the plain conflict');
select is(pg_temp.rv(2, pg_temp.pl(64, 'pending', 'acknowledged', jsonb_build_object('expected_movement_detachment_id', pg_temp.d(2)))), '{"status": "conflict"}', 'a report moved to another store (expected store differs) is the plain conflict');
select is(pg_temp.rv(2, pg_temp.pl(64, 'pending', 'acknowledged', jsonb_build_object('expected_movement_detachment_id', null))), '{"status": "conflict"}', 'a JSON null expected store must match a report with no store (it has one)');
select is(pg_temp.rv(2, pg_temp.pl(64, 'pending', 'acknowledged', jsonb_build_object('expected_movement_borrowed_to_detachment_id', pg_temp.d(2)))), '{"status": "conflict"}', 'an expected borrowed-to store the report does not have is the plain conflict');
select is(pg_temp.rv(2, pg_temp.pl(64, 'pending', 'acknowledged', jsonb_build_object('expected_movement_guard_id', pg_temp.g(1)))), '{"status": "conflict"}', 'a report of another guard is the plain conflict');
-- R1-B4 (catches the forward entry undoing a closed request while its order is still applied: the walk-back belongs to the cancel of the order)
select is(pg_temp.rv(2, pg_temp.pl(65, 'back_to_duty', 'approved_back_to_duty')), '22023|use_revert', 'back_to_duty -> approved_back_to_duty is refused here (use_revert)');
-- R1-B9 / R1-F1 (catches an owner-run write skipping the table's snapshot guard: an applied row may only move laterally here)
select is(pg_temp.rv(2, pg_temp.pl(69, 'flagged', 'approved_back_to_duty')), '22023|use_revert', 'approving a retyped, applied flagged row (it would overwrite prior_status) is refused');
select is(pg_temp.rv(2, pg_temp.pl(70, 'approved_back_to_duty', 'pending')), '22023|use_revert', 'an applied approved request sent back to pending (it would wipe prior_status) is refused');
select is(pg_temp.rv(2, pg_temp.pl(70, 'approved_back_to_duty', 'cancelled', jsonb_build_object('reason', 'x'))), '22023|use_revert', 'an applied approved request cancelled here (it would close the record with the guard still moved) is refused');
-- R1-B10 (catches a discipline approval or a withdrawal committing with a null audit reason)
select is(pg_temp.rv(2, pg_temp.pl(71, 'pending', 'approved_back_to_duty')), '22023|gm_review_movement: a written reason is required for this decision', 'a discipline-case approval with no reason is refused');
select is(pg_temp.rv(2, pg_temp.pl(71, 'pending', 'approved_back_to_duty', jsonb_build_object('reason', '   '))), '22023|gm_review_movement: a written reason is required for this decision', 'a discipline-case approval with a blank reason is refused');
select is(pg_temp.rv(2, pg_temp.pl(72, 'pending', 'withdrawn')), '22023|gm_review_movement: a written reason is required for this decision', 'a withdrawal with no reason is refused');
select is(pg_temp.rv(2, pg_temp.pl(72, 'pending', 'withdrawn', jsonb_build_object('reason', ' '))), '22023|gm_review_movement: a written reason is required for this decision', 'a withdrawal with a blank reason is refused');
-- R2-B3 (catches a tab-only reason passing the written-reason check and writing a visually blank audit reason)
select is(pg_temp.rv(2, pg_temp.pl(71, 'pending', 'approved_back_to_duty', jsonb_build_object('reason', E'\t'))), '22023|gm_review_movement: a written reason is required for this decision', 'a discipline-case approval with a tab-only reason is refused');
select is(pg_temp.rv(2, pg_temp.pl(72, 'pending', 'withdrawn', jsonb_build_object('reason', E'\t\n'))), '22023|gm_review_movement: a written reason is required for this decision', 'a withdrawal with a tab-and-newline-only reason is refused');
-- R3-B2 (catches a reason of only U+FEFF / U+00A0 / U+3000, which JS trim() strips and the app refuses, passing the database check and writing a visually blank audit reason)
select is(pg_temp.rv(2, pg_temp.pl(72, 'pending', 'withdrawn', jsonb_build_object('reason', U&'\FEFF\00A0\3000'))), '22023|gm_review_movement: a written reason is required for this decision', 'a withdrawal with a BOM / no-break-space / ideographic-space-only reason is refused');
reset role;
select is(pg_temp.world(), (select v from t_w where k = 'w0'), 'PHASE 1: every refusal and conflict above changed nothing (movements, guards, audit rows)');

-- ============================================================================================================
-- PHASE 2: the transitions, with every derived fact
-- ============================================================================================================
set local role authenticated;
-- apply, assignment order: catches an employee patch built from anything but the type (status on_duty, the order's store) and a prior_* read from anything but the LOCKED guard
select is(pg_temp.rv(2, pg_temp.pl(1, 'pending', 'acknowledged', jsonb_build_object('expected_status', 'on_vacation_leave', 'expected_detachment_id', pg_temp.d(1)))), '{"linked": null, "status": "committed"}', 'apply an AO: committed');
reset role;
select is(pg_temp.emp(1), 'on_duty|' || pg_temp.d(2), 'AO: the guard is on_duty at the order''s store (derived from the type and the movement, not the caller)');
select is((select review_status || '|' || applied_to_status || '|' || prior_status || '|' || prior_detachment_id || '|' || reviewer_id from public.guard_movement_reports where id = pg_temp.m(1)),
          'acknowledged|true|on_vacation_leave|' || pg_temp.d(1) || '|' || pg_temp.uid(2), 'AO: applied, prior_* = the locked guard''s status and store, reviewer = auth.uid()');
select is((select actor_id || '|' || actor_role || '|' || from_status || '|' || to_status from public.guard_movement_transition_audit where movement_id = pg_temp.m(1)),
          pg_temp.uid(2) || '|admin|pending|acknowledged', 'AO: the audit row carries auth.uid(), the derived role and the edge');
select is((select reviewed_at is not null from public.guard_movement_reports where id = pg_temp.m(1)), true, 'AO: reviewed_at is stamped');
-- apply, loan and status-only types
set local role authenticated;
select is(pg_temp.rv(2, pg_temp.pl(2, 'pending', 'borrowed')), '{"linked": null, "status": "committed"}', 'apply a loan: committed');
select is(pg_temp.rv(2, pg_temp.pl(3, 'pending', 'acknowledged')), '{"linked": null, "status": "committed"}', 'apply a status-only type: committed');
reset role;
select is(pg_temp.emp(2), 'borrowed|' || pg_temp.d(2), 'loan: the guard is borrowed at the borrowed-to store');
select is((select prior_status || '|' || prior_detachment_id || '|' || applied_to_status from public.guard_movement_reports where id = pg_temp.m(2)), 'on_duty|' || pg_temp.d(1) || '|true', 'loan: prior_* equals the locked guard');
select is(pg_temp.emp(3), 'on_sick_leave|' || pg_temp.d(1), 'status-only type: the status is the type''s and the store is NOT moved');
-- needs_review -> pending
set local role authenticated;
select is(pg_temp.rv(2, pg_temp.pl(11, 'needs_review', 'pending')), '{"linked": null, "status": "committed"}', 'needs_review -> pending: committed');
reset role;
select is((select review_status from public.guard_movement_reports where id = pg_temp.m(11)), 'pending', 'needs_review -> pending: the row is pending');
-- legacy unapplied flagged -> pending passes (nothing to revert), clearing the review stamps
set local role authenticated;
select is(pg_temp.rv(2, pg_temp.pl(17, 'flagged', 'pending')), '{"linked": null, "status": "committed"}', 'a legacy flagged row that was never applied goes back to pending (the routing is by the locked row, not the edge name)');
reset role;
select is((select review_status || '|' || applied_to_status || '|' || (reviewer_id is null) from public.guard_movement_reports where id = pg_temp.m(17)), 'pending|false|true', 'legacy flagged -> pending: reviewer cleared, still not applied');
-- unapplied cancel / withdraw, stamped by the function
select pg_temp.mk(18, 18, 'on_sick_leave', 'pending');
select pg_temp.mk(19, 19, 'on_sick_leave', 'pending');
select pg_temp.mk(20, 20, 'request_back_to_duty', 'approved_back_to_duty', jsonb_build_object('prior_status', 'on_duty'));
select pg_temp.mk(21, 21, 'on_sick_leave', 'needs_review');
set local role authenticated;
select is(pg_temp.rv(2, pg_temp.pl(18, 'pending', 'cancelled', jsonb_build_object('reason', 'filed twice'))), '{"linked": null, "status": "committed"}', 'cancel an unapplied pending report: committed');
select is(pg_temp.rv(2, pg_temp.pl(19, 'pending', 'withdrawn', jsonb_build_object('reason', 'asked to withdraw'))), '{"linked": null, "status": "committed"}', 'withdraw an unapplied pending report: committed');
select is(pg_temp.rv(2, pg_temp.pl(20, 'approved_back_to_duty', 'cancelled')), '{"linked": null, "status": "committed"}', 'cancel an approved back-to-duty request: committed');
select is(pg_temp.rv(2, pg_temp.pl(21, 'needs_review', 'cancelled')), '{"linked": null, "status": "committed"}', 'cancel a needs_review report: committed');
reset role;
select is((select cancelled_by || '|' || cancel_reason || '|' || (cancelled_at is not null) from public.guard_movement_reports where id = pg_temp.m(18)), pg_temp.uid(2) || '|filed twice|true', 'cancel: cancelled_by = auth.uid(), the reason and the stamp are written');
select is((select withdrawn_by || '|' || withdrawn_reason || '|' || (withdrawn_at is not null) from public.guard_movement_reports where id = pg_temp.m(19)), pg_temp.uid(2) || '|asked to withdraw|true', 'withdraw: withdrawn_by = auth.uid()');
-- lateral flag on an applied row: the guard and the snapshot are untouched, the reason becomes the note
set local role authenticated;
select is(pg_temp.rv(2, pg_temp.pl(16, 'acknowledged', 'flagged', jsonb_build_object('reason', 'check the dates'))), '{"linked": null, "status": "committed"}', 'acknowledged -> flagged (a lateral edge): committed');
reset role;
select is((select review_status || '|' || applied_to_status || '|' || prior_status || '|' || reviewer_notes from public.guard_movement_reports where id = pg_temp.m(16)), 'flagged|true|on_duty|check the dates', 'flag: applied and prior_* survive, the reason is the note');
-- RBTD approve / undo
select pg_temp.mk(12, 12, 'request_back_to_duty', 'pending');
select pg_temp.mk(13, 13, 'request_back_to_duty', 'flagged', jsonb_build_object('rbtd_leave_type', 'on_sick_leave'));
set local role authenticated;
select is(pg_temp.rv(2, pg_temp.pl(12, 'pending', 'approved_back_to_duty', jsonb_build_object('reason', 'cleared by the clinic'))), '{"linked": null, "status": "committed"}', 'approve a request: committed');
select is(pg_temp.rv(2, pg_temp.pl(13, 'flagged', 'approved_back_to_duty')), '{"linked": null, "status": "committed"}', 'approve a flagged request: committed');
reset role;
select is((select prior_status || '|' || reviewer_id || '|' || reviewer_notes from public.guard_movement_reports where id = pg_temp.m(12)), 'on_vacation_leave|' || pg_temp.uid(2) || '|cleared by the clinic', 'approve: prior_status is the LOCKED guard''s status, reviewer = auth.uid(), the reason is the note');
select is((select prior_status from public.guard_movement_reports where id = pg_temp.m(13)), 'on_sick_leave', 'approve: the form''s leave type wins over the guard''s status');
select is(pg_temp.emp(12), 'on_vacation_leave|' || pg_temp.d(1), 'approve: the guard is NOT flipped (the order does that)');
set local role authenticated;
select is(pg_temp.rv(2, pg_temp.pl(12, 'approved_back_to_duty', 'pending')), '{"linked": null, "status": "committed"}', 'approved -> pending: committed');
reset role;
select is((select review_status || '|' || (reviewer_id is null) || '|' || (prior_status is null) from public.guard_movement_reports where id = pg_temp.m(12)), 'pending|true|true', 'approved -> pending wipes the approval artifacts');

-- ---- the AO lifecycle: file an AO for a guard with an approved request, close the request with that AO id, cancel the AO through today's cancel path
select pg_temp.mk(30, 30, 'request_back_to_duty', 'approved_back_to_duty', jsonb_build_object('prior_status', 'on_vacation_leave'));
set local role authenticated;
select pg_temp.as_user(2);
insert into t_r select 'ao30', public.gm_file_movement(jsonb_build_object('row', jsonb_build_object('guard_id', pg_temp.g(30), 'movement_type', 'assignment_order',
         'detachment_id', pg_temp.d(2), 'effective_date', '2026-12-02'), 'expected_status', 'on_vacation_leave'))::text;
reset role;
update public.guard_movement_reports set review_status = 'back_to_duty', resulting_movement_id = (select (v::jsonb ->> 'id')::uuid from t_r where k = 'ao30') where id = pg_temp.m(30);   -- the close itself stays on gm_commit_transition until PR 3: set up directly, the walk-back below is the existing core's
-- the walk-back of the app's cancel finds the request by the link (transitionMovement: resulting_movement_id = AO id and review_status = back_to_duty)
select is((select r.id from public.guard_movement_reports r where r.resulting_movement_id = (select (v::jsonb ->> 'id')::uuid from t_r where k = 'ao30') and r.review_status = 'back_to_duty'), pg_temp.m(30), 'the AO-cancel lookup finds the request by the link');
set local role authenticated;
select pg_temp.as_user(2);
insert into t_r select 'cancel30', pg_temp.core_ct(jsonb_build_object(
  'id', ao.id, 'from', ao.review_status,
  'update', jsonb_build_object('review_status', 'cancelled', 'cancelled_at', now(), 'cancelled_by', pg_temp.uid(2), 'cancel_reason', 'pgtap'),
  'employee', jsonb_build_object('id', ao.guard_id, 'status', ao.prior_status, 'detachment_id', ao.prior_detachment_id),
  'linked', jsonb_build_object('id', pg_temp.m(30), 'update', jsonb_build_object('review_status', 'approved_back_to_duty', 'reviewer_id', pg_temp.uid(2), 'reviewed_at', now(),
            'prior_status', 'on_vacation_leave', 'resulting_movement_id', null),
            'audit', jsonb_build_object('from_status', 'back_to_duty', 'to_status', 'approved_back_to_duty', 'actor_id', pg_temp.uid(2), 'actor_role', 'admin', 'reason', null)),
  'audit', jsonb_build_object('from_status', ao.review_status, 'to_status', 'cancelled', 'actor_id', pg_temp.uid(2), 'actor_role', 'admin', 'reason', 'pgtap')))::text
  from public.guard_movement_reports ao where ao.id = (select (v::jsonb ->> 'id')::uuid from t_r where k = 'ao30');
reset role;
select is((select v::jsonb ->> 'linked' from t_r where k = 'cancel30'), 'updated', 'cancelling the AO walked the request back through the link');
select is((select review_status || '|' || (resulting_movement_id is null)::text from public.guard_movement_reports where id = pg_temp.m(30)), 'approved_back_to_duty|true', 'the request is approved again and no longer points at the cancelled AO');
select is(pg_temp.emp(30), 'on_vacation_leave|' || pg_temp.d(1), 'the AO''s revert restored the guard');

-- ---- round 1 allow cases (the positive controls of the refusals above)
set local role authenticated;
select is(pg_temp.rv(2, pg_temp.pl(64, 'pending', 'acknowledged', jsonb_build_object('expected_movement_type', 'on_sick_leave', 'expected_movement_guard_id', pg_temp.g(64), 'expected_movement_detachment_id', pg_temp.d(1),
          'expected_movement_borrowed_to_detachment_id', null))), '{"linked": null, "status": "committed"}', 'R1-B1: the facts the page read, unchanged, apply normally');
select is(pg_temp.rv(2, pg_temp.pl(15, 'flagged', 'acknowledged')), '{"linked": null, "status": "committed"}', 'R1-F1: the lateral flagged -> acknowledged on an applied row is still accepted');
-- R3-B1 catches: the reviewer's accept of a parked report applying it a second time beside its original, which is already applied (79): two applied identical reports (the allow case is R3-B1 (c), guard 99)
select is(pg_temp.rv(2, pg_temp.pl(80, 'needs_review', 'acknowledged')), '22023|twin_applied', 'R3-B1: a parked report whose original is already applied is refused on accept (twin_applied)');
select is(pg_temp.rv(2, pg_temp.pl(71, 'pending', 'approved_back_to_duty', jsonb_build_object('reason', 'cleared by the board'))), '{"linked": null, "status": "committed"}', 'R1-B10: a discipline-case approval with a written reason is accepted');
select is(pg_temp.rv(2, pg_temp.pl(72, 'pending', 'withdrawn', jsonb_build_object('reason', 'asked to withdraw'))), '{"linked": null, "status": "committed"}', 'R1-B10: a withdrawal with a reason is accepted');
reset role;
select is((select review_status || '|' || applied_to_status || '|' || prior_status from public.guard_movement_reports where id = pg_temp.m(15)), 'acknowledged|true|on_duty', 'R1-F1: the lateral edge keeps applied and prior_*');
select is((select reviewer_notes from public.guard_movement_reports where id = pg_temp.m(71)), 'cleared by the board', 'R1-B10: the discipline note is stored');

-- ============================================================================================================
-- review round 1 (R1-B1 blocking tag, R1-B2 tab-only licence reason, R1-B5 re-dated report): fixtures guards 81-86, movements 81-87
-- ============================================================================================================
insert into public.employees (id, employee_type, status, detachment_id, license_expiry_date) select pg_temp.g(n), 'guard', 'on_duty', pg_temp.d(1), public.licence_posting_today() + 400 from generate_series(81, 86) n;
update public.employees set status = 'on_vacation_leave' where id = pg_temp.g(82);
update public.employees set license_expiry_date = public.licence_posting_today() - 5 where id in (pg_temp.g(85), pg_temp.g(86));
insert into public.non_conforming_tags (employee_id, label_id, tagged_by, blocks_assignment_orders) select pg_temp.g(81), id, pg_temp.uid(2), true from public.non_conforming_tag_labels limit 1;
select pg_temp.mk(81, 81, 'assignment_order', 'pending', jsonb_build_object('detachment_id', pg_temp.d(2)));                                  -- R1-B1: AO of a guard with a blocking tag
select pg_temp.mk(84, 83, 'on_sick_leave', 'pending', jsonb_build_object('effective_date', '2026-12-02'));                                    -- R1-B5: the report was re-dated to 12-02 after the page read 12-01
select pg_temp.mk(85, 84, 'on_sick_leave', 'pending');
select pg_temp.mk(86, 85, 'assignment_order', 'pending', jsonb_build_object('detachment_id', pg_temp.d(2)));                                  -- R1-B2: expired guards, an order each
select pg_temp.mk(87, 86, 'assignment_order', 'pending', jsonb_build_object('detachment_id', pg_temp.d(2)));
insert into t_w values ('w1', pg_temp.world());
set local role authenticated;
-- R1-B1 (catches an Assignment Order applied through the DEFINER entry for a guard with an unresolved blocking tag: the funnel's pre-read is not under the lock and the core has no such rule)
select is(pg_temp.rv(2, pg_temp.pl(81, 'pending', 'acknowledged')), '22023|blocking_tag', 'a pending Assignment Order of a guard with an unresolved blocking tag is refused (blocking_tag)');
-- R1-B5 (catches a report re-dated after the page ran its duplicate check being applied on the new date: the date the check ran on must still be the row's)
select is(pg_temp.rv(2, pg_temp.pl(84, 'pending', 'acknowledged', jsonb_build_object('expected_movement_effective_date', '2026-12-01'))), '{"status": "conflict"}', 'a report re-dated since the page read it is the plain conflict');
reset role;
select is(pg_temp.world(), (select v from t_w where k = 'w1'), 'the refusals above changed nothing');
-- R1-B2 (catches a tab-only licence override reason authorising an expired-licence posting with a visually blank audit reason; enforce mode, an expired guard posted by an order)
update public.licence_posting_settings set mode = 'enforce' where id;
set local role authenticated;
select is(pg_temp.rv(2, pg_temp.pl(86, 'pending', 'acknowledged', jsonb_build_object('licence_override_reason', E'\t')))::jsonb ->> 'reason', 'licence_blocked', 'a tab-only licence reason does not override the expired-licence block');
select is(pg_temp.rv(2, pg_temp.pl(86, 'pending', 'acknowledged', jsonb_build_object('licence_override_reason', U&'\FEFF\3000')))::jsonb ->> 'reason', 'licence_blocked', 'a BOM / ideographic-space-only licence reason does not override it either');
reset role;
select is(pg_temp.emp(85), 'on_duty|' || pg_temp.d(1), 'the expired guard was not moved by either');
set local role authenticated;
select is(pg_temp.rv(2, pg_temp.pl(87, 'pending', 'acknowledged', jsonb_build_object('licence_override_reason', 'covering a vacancy'))), '{"linked": null, "status": "committed"}', 'a written licence reason still overrides (the allow case)');
-- and the unchanged-date allow case for R1-B5
select is(pg_temp.rv(2, pg_temp.pl(85, 'pending', 'acknowledged', jsonb_build_object('expected_movement_effective_date', '2026-12-01'))), '{"linked": null, "status": "committed"}', 'the date the page read, unchanged, applies normally');
reset role;
update public.licence_posting_settings set mode = 'report' where id;

-- ============================================================================================================
-- review round 2 (R2-B2 tag rows locked): fixture guard 88, movement 91
-- ============================================================================================================
insert into public.employees (id, employee_type, status, detachment_id) select pg_temp.g(n), 'guard', 'on_duty', pg_temp.d(1) from generate_series(88, 88) n;
insert into public.non_conforming_tags (employee_id, label_id, tagged_by, blocks_assignment_orders) select pg_temp.g(88), id, pg_temp.uid(2), false from public.non_conforming_tag_labels limit 1;
select pg_temp.mk(91, 88, 'assignment_order', 'pending', jsonb_build_object('detachment_id', pg_temp.d(2)));
select is((select xmax::text from public.non_conforming_tags where employee_id = pg_temp.g(88)), '0', 'fixture: the tag row is not locked yet');
set local role authenticated;
-- R2-B2 (catches HR flipping blocks_assignment_orders on an existing tag between the check and the posting: the review must hold the guard's tag rows to the commit)
select is(pg_temp.rv(2, pg_temp.pl(91, 'pending', 'acknowledged')), '{"linked": null, "status": "committed"}', 'an Assignment Order of a guard with a non-blocking tag is applied');
reset role;
select isnt((select xmax::text from public.non_conforming_tags where employee_id = pg_temp.g(88)), '0', 'the applying review holds the guard''s tag row (FOR SHARE), so a concurrent flag flip waits for it');

-- ============================================================================================================
-- PR 2b: the duplicate park (guards 89-92, movements 101-123; created_at set so the (created_at, id) order is explicit)
-- ============================================================================================================
insert into public.employees (id, employee_type, status, detachment_id) select pg_temp.g(n), 'guard', 'on_duty', pg_temp.d(1) from generate_series(89, 92) n;
-- guard 89: three identical pending reports, 101 < 102 < 103
select pg_temp.mk(101, 89, 'on_sick_leave', 'pending', jsonb_build_object('created_at', '2026-11-01T00:00:00Z'));
select pg_temp.mk(102, 89, 'on_sick_leave', 'pending', jsonb_build_object('created_at', '2026-11-02T00:00:00Z'));
select pg_temp.mk(103, 89, 'on_sick_leave', 'pending', jsonb_build_object('created_at', '2026-11-03T00:00:00Z'));
-- guard 90: 111 < 112 identical pending, and 113 already parked behind 112 (a live duplicate names 112)
select pg_temp.mk(111, 90, 'on_sick_leave', 'pending', jsonb_build_object('created_at', '2026-11-01T00:00:00Z'));
select pg_temp.mk(112, 90, 'on_sick_leave', 'pending', jsonb_build_object('created_at', '2026-11-02T00:00:00Z'));
select pg_temp.mk(113, 90, 'on_sick_leave', 'needs_review', jsonb_build_object('created_at', '2026-11-03T00:00:00Z', 'duplicate_of', pg_temp.m(112)));
-- guard 91: 121 pending, 123 a cancelled sibling; guard 92: 122 an identical report of ANOTHER guard
select pg_temp.mk(121, 91, 'on_sick_leave', 'pending', jsonb_build_object('created_at', '2026-11-03T00:00:00Z'));
select pg_temp.mk(123, 91, 'on_sick_leave', 'cancelled', jsonb_build_object('created_at', '2026-11-01T00:00:00Z'));
select pg_temp.mk(122, 92, 'on_sick_leave', 'pending', jsonb_build_object('created_at', '2026-11-01T00:00:00Z'));
insert into t_w values ('w2', pg_temp.world());
set local role authenticated;
-- R2-B2 (catches a park naming a NEWER twin: the older report would be parked behind the newer one, and the canonical row becomes the later filing)
select is(pg_temp.rv(2, pg_temp.pl(101, 'pending', 'needs_review', jsonb_build_object('duplicate_of', pg_temp.m(102)))), '22023|gm_review_movement: duplicate_of must be another live movement of the same guard', 'R2-B2: parking the oldest report behind a newer twin is refused');
select is(left(pg_temp.rv(2, pg_temp.pl(101, 'pending', 'needs_review', jsonb_build_object('duplicate_of', pg_temp.m(101)))), 5), '22023', 'R2-B2: parking a report behind itself is refused');
-- R3-B1 (catches a park behind an INTERMEDIATE twin: 103 behind 102 leaves 102 to be parked behind 101 next, so 103 would point at a parked row)
select is(pg_temp.rv(2, pg_temp.pl(103, 'pending', 'needs_review', jsonb_build_object('duplicate_of', pg_temp.m(102)))), '22023|gm_review_movement: duplicate_of must be another live movement of the same guard', 'R3-B1: parking the newest of three twins behind the middle one is refused');
-- R1-B8 (catches a park naming another guard's report or a cancelled one: the report would be hidden behind a row that cannot stand for it)
select is(pg_temp.rv(2, pg_temp.pl(121, 'pending', 'needs_review', jsonb_build_object('duplicate_of', pg_temp.m(122)))), '22023|gm_review_movement: duplicate_of must be another live movement of the same guard', 'R1-B8: parking behind another guard''s report is refused');
select is(pg_temp.rv(2, pg_temp.pl(121, 'pending', 'needs_review', jsonb_build_object('duplicate_of', pg_temp.m(123)))), '22023|gm_review_movement: duplicate_of must be another live movement of the same guard', 'R1-B8: parking behind a cancelled report is refused');
-- R4-B1 (catches parking a report that a live duplicate already names: 113 -> 112, then 112 parked behind 111 leaves 113 pointing at a parked row)
select is(pg_temp.rv(2, pg_temp.pl(112, 'pending', 'needs_review', jsonb_build_object('duplicate_of', pg_temp.m(111)))), '22023|has_duplicates', 'R4-B1: parking a report that a live duplicate names is refused (has_duplicates)');
-- catches a direct-call acknowledge of a twin skipping the park (a second applied copy of the same report): the older identical report exists, so only the park is allowed
select is(pg_temp.rv(2, pg_temp.pl(103, 'pending', 'acknowledged')), '22023|duplicate_exists', 'pending -> acknowledged with an older twin and no duplicate_of is refused (duplicate_exists)');
reset role;
select is(pg_temp.world(), (select v from t_w where k = 'w2'), 'the duplicate refusals above changed nothing');
set local role authenticated;
-- the allow case: the park naming the oldest twin
select is(pg_temp.rv(2, pg_temp.pl(102, 'pending', 'needs_review', jsonb_build_object('duplicate_of', pg_temp.m(101), 'reviewer_notes', 'dup note'))), '{"linked": null, "status": "committed"}', 'park behind the oldest twin: committed');
reset role;
-- catches a park that applies, mis-stamps or loses the link: needs_review, not applied, duplicate_of = the oldest, the note, reviewer = auth.uid(), the guard untouched, the audit row written
select is((select review_status || '|' || applied_to_status || '|' || duplicate_of || '|' || reviewer_notes || '|' || reviewer_id || '|' || (reviewed_at is not null) from public.guard_movement_reports where id = pg_temp.m(102)),
          'needs_review|false|' || pg_temp.m(101) || '|dup note|' || pg_temp.uid(2) || '|true', 'park: needs_review, not applied, duplicate_of the oldest, the note, reviewer = auth.uid()');
select is(pg_temp.emp(89), 'on_duty|' || pg_temp.d(1), 'park: the guard''s status and store are untouched');
select is((select actor_id || '|' || actor_role || '|' || from_status || '|' || to_status from public.guard_movement_transition_audit where movement_id = pg_temp.m(102)), pg_temp.uid(2) || '|admin|pending|needs_review', 'park: the audit row carries auth.uid(), the role and the edge');
set local role authenticated;
-- R3-B1 again, after the middle twin is parked: a park behind an already-parked twin is refused
select is(left(pg_temp.rv(2, pg_temp.pl(103, 'pending', 'needs_review', jsonb_build_object('duplicate_of', pg_temp.m(102)))), 5), '22023', 'R3-B1: parking behind an already-parked twin is refused');
-- catches duplicate_exists over-firing: the oldest of the twins is not a duplicate and still applies
select is(pg_temp.rv(2, pg_temp.pl(101, 'pending', 'acknowledged')), '{"linked": null, "status": "committed"}', 'the OLDEST identical pending report is not a duplicate and applies');
reset role;
select is(pg_temp.emp(89), 'on_sick_leave|' || pg_temp.d(1), 'the oldest twin applied the guard''s status');

-- ---- PR 2b round 1 (guards 93-95, movements 131-152) ------------------------------------------------------------------------------------------
insert into public.employees (id, employee_type, status, detachment_id) select pg_temp.g(n), 'guard', 'on_duty', pg_temp.d(1) from generate_series(93, 96) n;
-- guard 93: 131 (the original) cancelled, 132 parked behind it, 133 a newer identical pending report
select pg_temp.mk(131, 93, 'on_sick_leave', 'cancelled', jsonb_build_object('created_at', '2026-11-01T00:00:00Z'));
select pg_temp.mk(132, 93, 'on_sick_leave', 'needs_review', jsonb_build_object('created_at', '2026-11-02T00:00:00Z', 'duplicate_of', pg_temp.m(131)));
select pg_temp.mk(133, 93, 'on_sick_leave', 'pending', jsonb_build_object('created_at', '2026-11-03T00:00:00Z'));
-- guard 94: 141 a system-filed Assignment Order (outside the canonical set), 142 a newer canonical identical order
select pg_temp.mk(141, 94, 'assignment_order', 'pending', jsonb_build_object('created_at', '2026-11-01T00:00:00Z', 'detachment_id', pg_temp.d(2), 'submitted_by', '00000000-0000-0000-0000-0000000005a5'));
select pg_temp.mk(142, 94, 'assignment_order', 'pending', jsonb_build_object('created_at', '2026-11-02T00:00:00Z', 'detachment_id', pg_temp.d(2)));
-- guard 95: 151 < 152 identical pending
select pg_temp.mk(151, 95, 'on_sick_leave', 'pending', jsonb_build_object('created_at', '2026-11-01T00:00:00Z'));
select pg_temp.mk(152, 95, 'on_sick_leave', 'pending', jsonb_build_object('created_at', '2026-11-02T00:00:00Z'));
set local role authenticated;
-- R1-B4 (i) catches the dead end: after the original is cancelled, Reset to Pending of the parked copy must return it to the canonical set. A kept duplicate_of leaves it outside the set, so the newer
-- report becomes v_oldest and the reset copy is refused duplicate_exists on acknowledge (and has no valid park either): it can never be resolved
select is(pg_temp.rv(2, pg_temp.pl(132, 'needs_review', 'pending')), '{"linked": null, "status": "committed"}', 'R1-B4: the parked copy of a cancelled original is reset to pending');
reset role;
select is((select duplicate_of is null from public.guard_movement_reports where id = pg_temp.m(132)), true, 'R1-B4: Reset to Pending clears duplicate_of');
set local role authenticated;
select is(pg_temp.rv(2, pg_temp.pl(132, 'pending', 'acknowledged')), '{"linked": null, "status": "committed"}', 'R1-B4: the reset copy is now the oldest live report and acknowledges');
select is(pg_temp.rv(2, pg_temp.pl(133, 'pending', 'acknowledged')), '22023|duplicate_exists', 'R1-B4: the newer report is then refused as a duplicate of the reset copy (duplicate_exists)');
select is(pg_temp.rv(2, pg_temp.pl(133, 'pending', 'needs_review', jsonb_build_object('duplicate_of', pg_temp.m(132)))), '{"linked": null, "status": "committed"}', 'R1-B4: and parks behind it');
-- R1-B4 (ii) catches duplicate_exists firing for a row that is outside the canonical set with only a NEWER twin (a system-filed order is no "twin" of 142 and is older than it): the refusal needs a strictly older v_oldest
select is(pg_temp.rv(2, pg_temp.pl(141, 'pending', 'acknowledged')), '{"linked": null, "status": "committed"}', 'R1-B4: a system-filed order with only a newer canonical twin acknowledges (no duplicate_exists)');
reset role;
insert into t_w values ('w3', pg_temp.world());
set local role authenticated;
-- R1-B5 catches flagging as a way around the duplicate rule: pending -> flagged of a report with an older identical twin applies it without the park
select is(pg_temp.rv(2, pg_temp.pl(152, 'pending', 'flagged')), '22023|duplicate_exists', 'R1-B5: pending -> flagged with an older twin is refused (duplicate_exists)');
reset role;
select is(pg_temp.world(), (select v from t_w where k = 'w3'), 'R1-B5: the refused flag changed nothing');
set local role authenticated;
select is(pg_temp.rv(2, pg_temp.pl(151, 'pending', 'flagged')), '{"linked": null, "status": "committed"}', 'R1-B5: the OLDEST identical report can still be flagged');
reset role;

-- R2-F1 (guard 96): 162 is pending but still names a cancelled original (161); 163 is a newer identical canonical report. catches an apply that keeps duplicate_of: the applied row stays outside the canonical set,
-- so 163 would also be acknowledged (both twins applied)
select pg_temp.mk(161, 96, 'on_sick_leave', 'cancelled', jsonb_build_object('created_at', '2026-11-01T00:00:00Z'));
select pg_temp.mk(162, 96, 'on_sick_leave', 'pending', jsonb_build_object('created_at', '2026-11-02T00:00:00Z', 'duplicate_of', pg_temp.m(161)));
select pg_temp.mk(163, 96, 'on_sick_leave', 'pending', jsonb_build_object('created_at', '2026-11-03T00:00:00Z'));
set local role authenticated;
select is(pg_temp.rv(2, pg_temp.pl(162, 'pending', 'acknowledged')), '{"linked": null, "status": "committed"}', 'R2-F1: a pending row that names a cancelled original acknowledges');
reset role;
select is((select duplicate_of is null from public.guard_movement_reports where id = pg_temp.m(162)), true, 'R2-F1: the applied row no longer names a duplicate_of');
set local role authenticated;
select is(pg_temp.rv(2, pg_temp.pl(163, 'pending', 'acknowledged')), '22023|duplicate_exists', 'R2-F1: the newer identical report is refused as a duplicate of the applied row');
select is(pg_temp.rv(2, pg_temp.pl(163, 'pending', 'needs_review', jsonb_build_object('duplicate_of', pg_temp.m(162)))), '{"linked": null, "status": "committed"}', 'R2-F1: and parks behind it');
reset role;

-- R3-B1 (a), guard 97: the REVERSE review order of the R2-F1 fixture. 172 still names the cancelled 171, 173 is the newer canonical twin. catches the double apply: 173 applies first (172 is outside the canonical set, so 173 looks
-- like the oldest), then 172 (whose only twin 173 is newer, so no older-twin refusal) clears its link and applies too, leaving two applied identical reports
insert into public.employees (id, employee_type, status, detachment_id) select pg_temp.g(n), 'guard', 'on_duty', pg_temp.d(1) from generate_series(97, 98) n;
select pg_temp.mk(171, 97, 'on_sick_leave', 'cancelled', jsonb_build_object('created_at', '2026-11-01T00:00:00Z'));
select pg_temp.mk(172, 97, 'on_sick_leave', 'pending', jsonb_build_object('created_at', '2026-11-02T00:00:00Z', 'duplicate_of', pg_temp.m(171)));
select pg_temp.mk(173, 97, 'on_sick_leave', 'pending', jsonb_build_object('created_at', '2026-11-03T00:00:00Z'));
set local role authenticated;
select is(pg_temp.rv(2, pg_temp.pl(173, 'pending', 'acknowledged')), '{"linked": null, "status": "committed"}', 'R3-B1 (a): the newer twin acknowledges first (nothing is applied yet)');
reset role;
insert into t_w values ('w4', pg_temp.world());
set local role authenticated;
select is(pg_temp.rv(2, pg_temp.pl(172, 'pending', 'acknowledged')), '22023|twin_applied', 'R3-B1 (a): the older, link-bearing twin is then refused twin_applied (not applied a second time)');
reset role;
select is(pg_temp.world(), (select v from t_w where k = 'w4'), 'R3-B1 (a): the refused apply changed nothing (172 still names its original)');
select is((select count(*)::int from public.guard_movement_reports where guard_id = pg_temp.g(97) and applied_to_status), 1, 'R3-B1 (a): exactly one of the twins is applied');

-- R3-B1 (b), guard 98: the same double apply through RPC transitions only. catches the double apply when the original is cancelled, the newer twin applied, and the parked copy is reset and acknowledged: the reset copy
-- is then the oldest canonical row and passes the older-twin rule
select pg_temp.mk(181, 98, 'on_sick_leave', 'pending', jsonb_build_object('created_at', '2026-11-01T00:00:00Z'));
select pg_temp.mk(182, 98, 'on_sick_leave', 'needs_review', jsonb_build_object('created_at', '2026-11-02T00:00:00Z', 'duplicate_of', pg_temp.m(181)));
select pg_temp.mk(183, 98, 'on_sick_leave', 'pending', jsonb_build_object('created_at', '2026-11-03T00:00:00Z'));
set local role authenticated;
select is(pg_temp.rv(2, pg_temp.pl(181, 'pending', 'cancelled', jsonb_build_object('reason', 'x'))), '{"linked": null, "status": "committed"}', 'R3-B1 (b): the original is cancelled');
select is(pg_temp.rv(2, pg_temp.pl(183, 'pending', 'acknowledged')), '{"linked": null, "status": "committed"}', 'R3-B1 (b): the newer twin acknowledges (the parked copy is outside the canonical set)');
select is(pg_temp.rv(2, pg_temp.pl(182, 'needs_review', 'pending')), '{"linked": null, "status": "committed"}', 'R3-B1 (b): the parked copy is reset to pending');
reset role;
insert into t_w values ('w5', pg_temp.world());
set local role authenticated;
select is(pg_temp.rv(2, pg_temp.pl(182, 'pending', 'acknowledged')), '22023|twin_applied', 'R3-B1 (b): the reset copy is refused twin_applied (not applied beside the newer applied twin)');
reset role;
select is(pg_temp.world(), (select v from t_w where k = 'w5'), 'R3-B1 (b): the refused apply changed nothing');

-- R3-B1 (c), guard 99: the allow case. catches the twin_applied check refusing the reviewer's accept of a parked report whose original is NOT applied (still pending): accepting it is how a parked report leaves needs_review forward
insert into public.employees (id, employee_type, status, detachment_id) select pg_temp.g(n), 'guard', 'on_duty', pg_temp.d(1) from generate_series(99, 99) n;
select pg_temp.mk(191, 99, 'on_sick_leave', 'pending', jsonb_build_object('created_at', '2026-11-01T00:00:00Z'));
select pg_temp.mk(192, 99, 'on_sick_leave', 'needs_review', jsonb_build_object('created_at', '2026-11-02T00:00:00Z', 'duplicate_of', pg_temp.m(191)));
set local role authenticated;
select is(pg_temp.rv(2, pg_temp.pl(192, 'needs_review', 'acknowledged')), '{"linked": null, "status": "committed"}', 'R3-B1 (c): a parked report whose original is not applied can still be accepted: needs_review -> acknowledged applies');
reset role;
-- R4-B1 catches: the accept keeping duplicate_of, so the applied 192 stays outside the canonical set; once its original is cancelled, a new identical filing no longer sees an older canonical twin
select is((select duplicate_of is null from public.guard_movement_reports where id = pg_temp.m(192)), true, 'R4-B1: the accepted parked report no longer names a duplicate_of');
select pg_temp.mk(193, 99, 'on_sick_leave', 'pending', jsonb_build_object('created_at', '2026-11-03T00:00:00Z'));
set local role authenticated;
select is(pg_temp.rv(2, pg_temp.pl(191, 'pending', 'cancelled', jsonb_build_object('reason', 'x'))), '{"linked": null, "status": "committed"}', 'R4-B1: the original is cancelled');
select is(pg_temp.rv(2, pg_temp.pl(193, 'pending', 'acknowledged')), '22023|duplicate_exists', 'R4-B1: a new identical report is refused as a duplicate of the accepted (now canonical) report: duplicate_exists');
reset role;

-- ---- an UNAPPLIED order that a completed back-to-duty request still points at (the order was un-applied after the close): its cancel walks the request back in the same commit, as the applied order's cancel does
-- Catches the cancel leaving the request back_to_duty and pointing at a cancelled order with the guard still on leave, reported as plain success.
insert into public.employees (id, employee_type, status, detachment_id) select pg_temp.g(n), 'guard', 'on_vacation_leave', pg_temp.d(1) from generate_series(300, 301) n;
-- the close needs an applied order (the table's link guard); the order is then un-applied back to pending (the owner-run update, as an editor's un-apply does), the request still pointing at it
select pg_temp.mk(300, 300, 'assignment_order', 'acknowledged', jsonb_build_object('detachment_id', pg_temp.d(1), 'applied_to_status', true, 'prior_status', 'on_duty', 'prior_detachment_id', pg_temp.d(1)));
select pg_temp.mk(301, 300, 'request_back_to_duty', 'back_to_duty', jsonb_build_object('resulting_movement_id', pg_temp.m(300), 'rbtd_leave_type', 'on_vacation_leave'));
update public.guard_movement_reports set review_status = 'pending', applied_to_status = false, prior_status = null, prior_detachment_id = null where id = pg_temp.m(300);
select is(pg_temp.rv(2, pg_temp.pl(300, 'pending', 'cancelled', jsonb_build_object('reason', 'wrong order'))), '{"linked": "updated", "status": "committed"}', 'B ALLOW: cancelling the pending order commits and reports the request walked back');
select is((select r.review_status || '|' || coalesce(r.resulting_movement_id::text, '-') || '|' || coalesce(r.prior_status, '-') from public.guard_movement_reports r where r.id = pg_temp.m(301)), 'approved_back_to_duty|-|on_vacation_leave', 'B: the request is open again, its link cleared, the leave it returns from kept');
select is(pg_temp.emp(300), 'on_vacation_leave|' || pg_temp.d(1)::text, 'B: the guard was never moved by an order that never applied');
-- control: a pending order NO request points at cancels as before, no walk-back
select pg_temp.mk(302, 301, 'assignment_order', 'pending', jsonb_build_object('detachment_id', pg_temp.d(2)));
select is(pg_temp.rv(2, pg_temp.pl(302, 'pending', 'cancelled', jsonb_build_object('reason', 'wrong order'))), '{"linked": null, "status": "committed"}', 'B control: an order no request points at cancels with no walk-back');
reset role;
-- B refusal: the request the order closed is held for a super-admin check. Catches a held request being reopened by the cancel (its link and prior_status rewritten) instead of the cancel refusing with nothing written.
insert into public.employees (id, employee_type, status, detachment_id) select pg_temp.g(n), 'guard', 'on_vacation_leave', pg_temp.d(1) from generate_series(303, 304) n;
select pg_temp.mk(303, 303, 'assignment_order', 'acknowledged', jsonb_build_object('detachment_id', pg_temp.d(1), 'applied_to_status', true, 'prior_status', 'on_duty', 'prior_detachment_id', pg_temp.d(1)));
select pg_temp.mk(304, 303, 'request_back_to_duty', 'back_to_duty', jsonb_build_object('resulting_movement_id', pg_temp.m(303), 'rbtd_leave_type', 'on_vacation_leave'));
update public.guard_movement_reports set review_status = 'pending', applied_to_status = false, prior_status = null, prior_detachment_id = null where id = pg_temp.m(303);
insert into public.gm_untrusted_movements (movement_id, reason) values (pg_temp.m(304), 'pgTAP held for a super-admin check');
set local role authenticated;
select is(pg_temp.rv(2, pg_temp.pl(303, 'pending', 'cancelled', jsonb_build_object('reason', 'wrong order'))), '22023|provenance_unverified', 'B DENY: the order whose request is held for a super-admin check is refused: provenance_unverified');
reset role;
select is((select o.review_status || '|' || r.review_status || '|' || coalesce(r.resulting_movement_id::text, '-') from public.guard_movement_reports o, public.guard_movement_reports r where o.id = pg_temp.m(303) and r.id = pg_temp.m(304)), 'pending|back_to_duty|' || pg_temp.m(303)::text, 'B DENY: nothing was written: the order is still pending, the request still back_to_duty and linked');
-- B retry: the guard has another open back-to-duty request, so the one-open-request index refuses the walk-back; the cancel still commits without it
select pg_temp.mk(305, 304, 'assignment_order', 'acknowledged', jsonb_build_object('detachment_id', pg_temp.d(1), 'applied_to_status', true, 'prior_status', 'on_duty', 'prior_detachment_id', pg_temp.d(1)));
select pg_temp.mk(306, 304, 'request_back_to_duty', 'back_to_duty', jsonb_build_object('resulting_movement_id', pg_temp.m(305), 'rbtd_leave_type', 'on_vacation_leave'));
select pg_temp.mk(307, 304, 'request_back_to_duty', 'pending');
update public.guard_movement_reports set review_status = 'pending', applied_to_status = false, prior_status = null, prior_detachment_id = null where id = pg_temp.m(305);
set local role authenticated;
select is(pg_temp.rv(2, pg_temp.pl(305, 'pending', 'cancelled', jsonb_build_object('reason', 'wrong order'))), '{"linked": "skipped", "status": "committed"}', 'B ALLOW: with another open back-to-duty request for the guard the cancel still commits and reports the walk-back skipped');
reset role;
select is((select o.review_status || '|' || r.review_status || '|' || coalesce(r.resulting_movement_id::text, '-') from public.guard_movement_reports o, public.guard_movement_reports r where o.id = pg_temp.m(305) and r.id = pg_temp.m(306)), 'cancelled|back_to_duty|' || pg_temp.m(305)::text, 'B: the order is cancelled and the request stays back_to_duty, untouched');
-- B whitespace: the edit RPC stores rbtd_leave_type untrimmed; a blank one must not become the reopened request's prior_status. Catches '   ' kept as prior_status instead of the guard's current status.
insert into public.employees (id, employee_type, status, detachment_id) values (pg_temp.g(308), 'guard', 'on_vacation_leave', pg_temp.d(1));
select pg_temp.mk(308, 308, 'assignment_order', 'acknowledged', jsonb_build_object('detachment_id', pg_temp.d(1), 'applied_to_status', true, 'prior_status', 'on_duty', 'prior_detachment_id', pg_temp.d(1)));
select pg_temp.mk(309, 308, 'request_back_to_duty', 'back_to_duty', jsonb_build_object('resulting_movement_id', pg_temp.m(308), 'rbtd_leave_type', '   '));
update public.guard_movement_reports set review_status = 'pending', applied_to_status = false, prior_status = null, prior_detachment_id = null where id = pg_temp.m(308);
set local role authenticated;
select is(pg_temp.rv(2, pg_temp.pl(308, 'pending', 'cancelled', jsonb_build_object('reason', 'wrong order'))), '{"linked": "updated", "status": "committed"}', 'B whitespace: the cancel commits and walks the request back');
reset role;
select is((select r.review_status || '|' || coalesce(r.prior_status, '-') from public.guard_movement_reports r where r.id = pg_temp.m(309)), 'approved_back_to_duty|on_vacation_leave', 'B whitespace: a blank leave type falls back to the guard''s current status, not whitespace');

-- B whitespace (tab / line break): btrim with no character list strips spaces only; the app's blank rule (and gm_revert_movement) also counts tab, CR, LF, FF and VT. Catches a tab-and-newline-only leave type kept as prior_status.
insert into public.employees (id, employee_type, status, detachment_id) values (pg_temp.g(310), 'guard', 'on_vacation_leave', pg_temp.d(1));
select pg_temp.mk(310, 310, 'assignment_order', 'acknowledged', jsonb_build_object('detachment_id', pg_temp.d(1), 'applied_to_status', true, 'prior_status', 'on_duty', 'prior_detachment_id', pg_temp.d(1)));
select pg_temp.mk(311, 310, 'request_back_to_duty', 'back_to_duty', jsonb_build_object('resulting_movement_id', pg_temp.m(310), 'rbtd_leave_type', E' \t\n\r\f\x0B'));
update public.guard_movement_reports set review_status = 'pending', applied_to_status = false, prior_status = null, prior_detachment_id = null where id = pg_temp.m(310);
set local role authenticated;
select is(pg_temp.rv(2, pg_temp.pl(310, 'pending', 'cancelled', jsonb_build_object('reason', 'wrong order'))), '{"linked": "updated", "status": "committed"}', 'B whitespace (tab / line break): the cancel commits and walks the request back');
reset role;
select is((select r.review_status || '|' || coalesce(r.prior_status, '-') from public.guard_movement_reports r where r.id = pg_temp.m(311)), 'approved_back_to_duty|on_vacation_leave', 'B whitespace (tab / line break): a blank leave type falls back to the guard''s current status, not the control characters');

select * from finish();
rollback;
