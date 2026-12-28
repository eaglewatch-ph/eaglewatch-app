-- Proof for gm_submit_movement (#2900 PR 6, migration 20270128150000_gm_submit_movement.sql), executed as the REAL session roles (`set local role` + request.jwt.claims).
-- Run by `supabase test db`. Under test: the one door for a pending movement row (a supervisor's filing, an admin's request_back_to_duty): gate first, positive key list, derived
-- columns, the duplicate probe under the guard lock, the RBTD discipline derivation, terminal guard / blocking tag, the one-open-RBTD index, the ACL.
-- Synthetic fixtures only (.invalid addresses, fixed UUIDs); everything rolls back.
begin;
create extension if not exists pgtap with schema extensions;
select plan(129);

-- ---- fixtures -------------------------------------------------------------------------------------------------------
-- a1 admin with Deployment edit; a2 admin whose only classification is restricted 'write' on deployment; c1 supervises D1; c2 supervises D2; c3 supervises nothing; b1 an inactive supervisor
insert into auth.users (id, email, aud, role) values
  ('a6a6a6a6-0000-4000-8000-0000000000a1', 'pgtap-gsm-admin@pgtap.invalid',    'authenticated', 'authenticated'),
  ('a6a6a6a6-0000-4000-8000-0000000000a2', 'pgtap-gsm-readonly@pgtap.invalid', 'authenticated', 'authenticated'),
  ('a6a6a6a6-0000-4000-8000-0000000000c1', 'pgtap-gsm-sup1@pgtap.invalid',     'authenticated', 'authenticated'),
  ('a6a6a6a6-0000-4000-8000-0000000000c2', 'pgtap-gsm-sup2@pgtap.invalid',     'authenticated', 'authenticated'),
  ('a6a6a6a6-0000-4000-8000-0000000000c3', 'pgtap-gsm-sup3@pgtap.invalid',     'authenticated', 'authenticated'),
  ('a6a6a6a6-0000-4000-8000-0000000000b1', 'pgtap-gsm-inactive@pgtap.invalid', 'authenticated', 'authenticated');
insert into public.admin_section_restrictions (classification, section_key, restricted_action) values ('accounting', 'deployment', 'write') on conflict do nothing;
update public.profiles set roles = array['admin'], admin_classifications = array['deployment'], status = 'active' where id = 'a6a6a6a6-0000-4000-8000-0000000000a1';
update public.profiles set roles = array['admin'], admin_classifications = array['accounting'], status = 'active' where id = 'a6a6a6a6-0000-4000-8000-0000000000a2';
update public.profiles set roles = array['supervisor'], status = 'active' where id in ('a6a6a6a6-0000-4000-8000-0000000000c1', 'a6a6a6a6-0000-4000-8000-0000000000c2', 'a6a6a6a6-0000-4000-8000-0000000000c3');
update public.profiles set roles = array['supervisor'], status = 'inactive' where id = 'a6a6a6a6-0000-4000-8000-0000000000b1';

insert into public.clients (id, name) values ('c6c6c6c6-0000-4000-8000-000000000001', 'pgTAP GSM Client');
insert into public.detachments (id, name, area, city, client_id, start_date) values
  ('d6d6d6d6-0000-4000-8000-000000000001', 'pgTAP GSM D1', 'NCR', 'Pgtap City', 'c6c6c6c6-0000-4000-8000-000000000001', '2025-01-01'),
  ('d6d6d6d6-0000-4000-8000-000000000002', 'pgTAP GSM D2', 'NCR', 'Pgtap City', 'c6c6c6c6-0000-4000-8000-000000000001', '2025-01-01');
insert into public.employees (id, employee_type, status, full_name, user_id) values
  ('e6e6e6e6-0000-4000-8000-0000000000d1', 'supervisor', 'on_duty', 'Pgtap GSM Sup D1', 'a6a6a6a6-0000-4000-8000-0000000000c1'),
  ('e6e6e6e6-0000-4000-8000-0000000000d2', 'supervisor', 'on_duty', 'Pgtap GSM Sup D2', 'a6a6a6a6-0000-4000-8000-0000000000c2');
insert into public.detachment_supervisors (detachment_id, employee_id) values
  ('d6d6d6d6-0000-4000-8000-000000000001', 'e6e6e6e6-0000-4000-8000-0000000000d1'),
  ('d6d6d6d6-0000-4000-8000-000000000002', 'e6e6e6e6-0000-4000-8000-0000000000d2');

create function pg_temp.g(n int) returns uuid language sql immutable as $f$ select ('e6e6e6e6-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid $f$;
-- one guard at D1 in p_status
create function pg_temp.mk(n int, p_status text default 'on_duty') returns uuid language plpgsql as $f$
begin
  insert into public.employees (id, employee_type, status, detachment_id) values (pg_temp.g(n), 'guard', p_status, 'd6d6d6d6-0000-4000-8000-000000000001');
  return pg_temp.g(n);
end $f$;
-- the row of a submission for guard n at D1 (or p_det) on 2026-11-01 to 2026-11-03 (the end date most types require), plus p_extra
create function pg_temp.mrow(n int, p_type text, p_extra jsonb default '{}'::jsonb, p_det uuid default 'd6d6d6d6-0000-4000-8000-000000000001') returns jsonb language sql as $f$
  select jsonb_build_object('guard_id', pg_temp.g(n), 'movement_type', p_type, 'detachment_id', p_det, 'effective_date', '2026-11-01', 'expected_return', '2026-11-03') || p_extra
$f$;
create function pg_temp.as_user(p_id text) returns void language sql as $f$
  select set_config('request.jwt.claims', case when p_id = '' then '{"role":"authenticated"}' else json_build_object('sub', p_id, 'role', 'authenticated')::text end, true)
$f$;
create function pg_temp.sub(p_row jsonb) returns jsonb language sql as $f$ select public.gm_submit_movement(p_row) $f$;
create temp table t_r(k text primary key, reply jsonb);
grant all on t_r to authenticated;
select pg_temp.mk(g) from generate_series(1, 30) g;
-- the private attachment the supervisor uploaded (the attachment trigger accepts only a stored object the caller owns)
insert into storage.objects (bucket_id, name, owner_id) values ('movement-documents', 'guard-movements/photos/a6a6a6a6-0000-4000-8000-0000000000c1/1-a.jpg', 'a6a6a6a6-0000-4000-8000-0000000000c1');

-- ===== 1. shape and ACL ===============================================================================================
select is((select prosecdef from pg_proc where oid = 'public.gm_submit_movement(jsonb)'::regprocedure), true, 'gm_submit_movement is SECURITY DEFINER');
select ok((select 'search_path=public, pg_temp' = any (proconfig) and 'lock_timeout=5s' = any (proconfig) from pg_proc where oid = 'public.gm_submit_movement(jsonb)'::regprocedure), 'proconfig pins search_path and lock_timeout 5s');
select is((select count(*)::int from pg_proc where proname = 'gm_submit_movement' and pronamespace = 'public'::regnamespace), 1, 'exactly one overload');
select is((select array_agg(distinct pg_get_userbyid(a.grantee)::text order by pg_get_userbyid(a.grantee)::text) from pg_proc p, aclexplode(p.proacl) a where p.oid = 'public.gm_submit_movement(jsonb)'::regprocedure),
          array['authenticated', 'postgres'], 'ACL: the owner and authenticated only (no PUBLIC, no anon: catches a DROP+CREATE that re-granted anon)');
select is(has_function_privilege('anon', 'public.gm_submit_movement(jsonb)', 'EXECUTE'), false, 'anon cannot execute');
select is(has_function_privilege('authenticated', 'public._gm_rbtd_discipline(jsonb)', 'EXECUTE') or has_function_privilege('authenticated', 'public.gm_supervisor_filable_type(text)', 'EXECUTE'), false, 'the two helpers are owner-only');

-- ===== 2. gate: every deny comes before any write =====================================================================
set local role anon;
select throws_ok($$ select public.gm_submit_movement('{}'::jsonb) $$, '42501', null, 'anon: permission denied for the function');
set local role authenticated;
select pg_temp.as_user('');
select throws_ok(format('select public.gm_submit_movement(%L::jsonb)', pg_temp.mrow(1, 'on_sick_leave')), '42501', null, 'claims with no subject: refused');
select pg_temp.as_user('a6a6a6a6-0000-4000-8000-0000000000b1');
select throws_ok(format('select public.gm_submit_movement(%L::jsonb)', pg_temp.mrow(1, 'on_sick_leave')), '42501', null, 'an inactive supervisor: refused');
select pg_temp.as_user('a6a6a6a6-0000-4000-8000-0000000000a2');
select throws_ok(format('select public.gm_submit_movement(%L::jsonb)', pg_temp.mrow(1, 'request_back_to_duty', '{"rbtd_recommendation":"back_to_duty"}')), '42501', null, 'an admin without Deployment edit: refused (deny)');
select pg_temp.as_user('a6a6a6a6-0000-4000-8000-0000000000c3');
select throws_ok(format('select public.gm_submit_movement(%L::jsonb)', pg_temp.mrow(1, 'on_sick_leave')), '42501', null, 'a supervisor who supervises nothing: refused');
select pg_temp.as_user('a6a6a6a6-0000-4000-8000-0000000000c2');
select throws_ok(format('select public.gm_submit_movement(%L::jsonb)', pg_temp.mrow(1, 'on_sick_leave')), '42501', null, 'a supervisor of D2 filing a D1 guard into D1: out of scope, refused');
select throws_ok(format('select public.gm_submit_movement(%L::jsonb)', pg_temp.mrow(1, 'on_sick_leave', '{}', 'd6d6d6d6-0000-4000-8000-000000000002')), '42501', null, 'a supervisor of D2 filing a D1 guard into D2: the guard is not on that roster, refused');
select pg_temp.as_user('a6a6a6a6-0000-4000-8000-0000000000c1');
select throws_ok(format('select public.gm_submit_movement(%L::jsonb)', pg_temp.mrow(1, 'on_vacation_leave')), '42501', null, 'a supervisor: a non-filable type (vacation leave) refused');
select throws_ok(format('select public.gm_submit_movement(%L::jsonb)', pg_temp.mrow(1, 'assignment_order')), '42501', null, 'a supervisor: an assignment order refused');
select throws_ok(format('select public.gm_submit_movement(%L::jsonb)', pg_temp.mrow(1, 'new_guard')), '42501', null, 'a supervisor: new_guard refused');
reset role;
select is((select count(*)::int from public.guard_movement_reports where guard_id = any (select pg_temp.g(g) from generate_series(1, 30) g)), 0, 'the refused calls wrote nothing');

-- ===== 3. allow: a supervisor files; every derived column is the database's ===========================================
set local role authenticated;
select pg_temp.as_user('a6a6a6a6-0000-4000-8000-0000000000c1');
insert into t_r values ('sl', pg_temp.sub(pg_temp.mrow(1, 'on_sick_leave', '{"expected_return":"2026-11-04","notes":"pgTAP sick","photo_urls":["movement-documents/guard-movements/photos/a6a6a6a6-0000-4000-8000-0000000000c1/1-a.jpg"],
  "submitted_by":"a6a6a6a6-0000-4000-8000-0000000000a1","review_status":"pending","applied_to_status":false}')));
reset role;
select is((select reply->>'status' from t_r where k = 'sl'), 'committed', 'allow: a supervisor submits a sick leave');
select is((select reply->>'review_status' from t_r where k = 'sl'), 'pending', 'allow: pending');
select is((select submitted_by from public.guard_movement_reports where id = (select (reply->>'id')::uuid from t_r where k = 'sl')), 'a6a6a6a6-0000-4000-8000-0000000000c1'::uuid, 'a forged submitted_by is overwritten with auth.uid() (catches a trusted caller value)');
select is((select applied_to_status from public.guard_movement_reports where id = (select (reply->>'id')::uuid from t_r where k = 'sl')), false, 'applied_to_status false');
select is((select photo_urls from public.guard_movement_reports where id = (select (reply->>'id')::uuid from t_r where k = 'sl')), array['movement-documents/guard-movements/photos/a6a6a6a6-0000-4000-8000-0000000000c1/1-a.jpg'], 'photo_urls (an accepted fact) is stored');
select is((select status from public.employees where id = pg_temp.g(1)), 'on_duty', 'the guard is untouched (nothing applied)');

-- ===== 4. refused payloads (22023), nothing written ====================================================================
set local role authenticated;
select pg_temp.as_user('a6a6a6a6-0000-4000-8000-0000000000c1');
select throws_ok(format('select public.gm_submit_movement(%L::jsonb)', pg_temp.mrow(2, 'on_sick_leave', '{"duplicate_of":"f6f6f6f6-0000-4000-8000-000000000001"}')), '22023', null, 'duplicate_of is refused (Rev 3.4: the database derives it)');
select throws_ok(format('select public.gm_submit_movement(%L::jsonb)', pg_temp.mrow(2, 'on_sick_leave', '{"source_leave_application_id":"f6f6f6f6-0000-4000-8000-000000000001"}')), '22023', null, 'source_leave_application_id refused');
select throws_ok(format('select public.gm_submit_movement(%L::jsonb)', pg_temp.mrow(2, 'on_sick_leave', '{"applied_seq":5}')), '22023', null, 'applied_seq refused');
-- catches a filer pre-stamping the discipline notice outbox on the row they submit (a stamped sent_at would suppress the admins' notice for good)
select throws_ok(format('select public.gm_submit_movement(%L::jsonb)', pg_temp.mrow(2, 'on_sick_leave', '{"discipline_notice_sent_at":"2027-01-01T00:00:00Z"}')), '22023', null, 'discipline_notice_sent_at refused (the notice outbox is the delivery module''s)');
select throws_ok(format('select public.gm_submit_movement(%L::jsonb)', pg_temp.mrow(2, 'on_sick_leave', '{"discipline_notice_claim":"f6f6f6f6-0000-4000-8000-000000000001"}')), '22023', null, 'discipline_notice_claim refused');
select throws_ok(format('select public.gm_submit_movement(%L::jsonb)', pg_temp.mrow(2, 'on_sick_leave', '{"review_status":"acknowledged"}')), '22023', null, 'an applied review_status refused');
select throws_ok(format('select public.gm_submit_movement(%L::jsonb)', pg_temp.mrow(2, 'on_sick_leave', '{"applied_to_status":true}')), '22023', null, 'applied_to_status true refused');
select throws_ok(format('select public.gm_submit_movement(%L::jsonb)', pg_temp.mrow(2, 'on_sick_leave', '{"reviewer_id":"a6a6a6a6-0000-4000-8000-0000000000a1"}')), '22023', null, 'reviewer_id refused');
select throws_ok(format('select public.gm_submit_movement(%L::jsonb)', pg_temp.mrow(2, 'on_sick_leave', '{"exit_sub_reason":"x"}')), '22023', null, 'a column outside the type''s list refused');
select throws_ok(format('select public.gm_submit_movement(%L::jsonb)', pg_temp.mrow(2, 'on_sick_leave', '{"photo_urls":"x"}')), '22023', null, 'photo_urls that is not an array refused');
select pg_temp.as_user('a6a6a6a6-0000-4000-8000-0000000000a1');
select throws_ok(format('select public.gm_submit_movement(%L::jsonb)', pg_temp.mrow(2, 'assignment_order', '{"ao_control_no":"AO-1"}')), '22023', null, 'ao_control_no refused (the database hands the number out)');
select throws_ok(format('select public.gm_submit_movement(%L::jsonb)', pg_temp.mrow(2, 'new_guard')), '22023', null, 'new_guard refused for an admin too');
select throws_ok(format('select public.gm_submit_movement(%L::jsonb)', pg_temp.mrow(2, 'assignment_order', '{"training_warning":{"reason":"x"}}')), '22023', null, 'training_warning with the wrong keys refused');
select throws_ok(format('select public.gm_submit_movement(%L::jsonb)', pg_temp.mrow(2, 'on_sick_leave', '{"training_warning":{"reason":"x"}}')), '22023', null, 'training_warning on a non-AO refused');
reset role;
select is((select count(*)::int from public.guard_movement_reports where guard_id = pg_temp.g(2)), 0, 'the refused payloads wrote nothing');

-- ===== 5. admin: an assignment order with photo_urls + training_warning passes, pending, nothing applied ================
set local role authenticated;
select pg_temp.as_user('a6a6a6a6-0000-4000-8000-0000000000a1');
insert into t_r values ('ao', pg_temp.sub(pg_temp.mrow(3, 'assignment_order',
  '{"photo_urls":[],"training_warning":{"reason":"r","curriculum_id":null,"curriculum_name":"c","worst_due_at":null,"grace_ends_at":null,"past_grace":false,"mode":"warn","checked_at":"2026-11-01T00:00:00Z"}}')));
reset role;
select is((select reply->>'review_status' from t_r where k = 'ao'), 'pending', 'allow: an admin AO submission is a pending row');
select is((select training_warning->>'curriculum_name' from public.guard_movement_reports where id = (select (reply->>'id')::uuid from t_r where k = 'ao')), 'c', 'training_warning (accepted fact) stored');
select is((select status from public.employees where id = pg_temp.g(3)), 'on_duty', 'an admin submission applies nothing');
select ok((select ao_control_no like '26-11-01-%' from public.guard_movement_reports where id = (select (reply->>'id')::uuid from t_r where k = 'ao')), '#396: a pending AO submission is numbered');
select is((select ao_control_no from public.guard_movement_reports where id = (select (reply->>'id')::uuid from t_r where k = 'sl')), null::text, '#396: a supervisor''s sick leave gets no number');

-- ===== 6. terminal guard and blocking tag =============================================================================
select pg_temp.mk(31, 'resigned');
insert into public.non_conforming_tags (id, employee_id, label_id, blocks_assignment_orders, tagged_by)
  values ('f6f6f6f6-0000-4000-8000-0000000000f9', pg_temp.g(4), (select id from public.non_conforming_tag_labels order by sort_order, id limit 1), true, 'a6a6a6a6-0000-4000-8000-0000000000a1');
set local role authenticated;
select pg_temp.as_user('a6a6a6a6-0000-4000-8000-0000000000c1');
select throws_ok(format('select public.gm_submit_movement(%L::jsonb)', pg_temp.mrow(31, 'on_sick_leave')), '22023', 'terminal_guard', 'a permanently-out guard: refused terminal_guard');
select pg_temp.as_user('a6a6a6a6-0000-4000-8000-0000000000a1');
select throws_ok(format('select public.gm_submit_movement(%L::jsonb)', pg_temp.mrow(4, 'assignment_order')), '22023', 'blocking_tag', 'an AO for a guard with an unresolved blocking tag: refused');
reset role;
update public.non_conforming_tags set resolved_at = now(), resolved_by = 'a6a6a6a6-0000-4000-8000-0000000000a1' where id = 'f6f6f6f6-0000-4000-8000-0000000000f9';
set local role authenticated;
select pg_temp.as_user('a6a6a6a6-0000-4000-8000-0000000000a1');
select lives_ok(format('select public.gm_submit_movement(%L::jsonb)', pg_temp.mrow(4, 'assignment_order')), 'the same AO files once the tag is resolved (control)');
reset role;
select is((select count(*)::int from public.guard_movement_reports where guard_id = pg_temp.g(31)), 0, 'the terminal refusal wrote nothing');

-- ===== 7. request_back_to_duty ===========================================================================================
insert into public.ias_records (id, guard_id, filed_by) values
  ('f6f6f6f6-0000-4000-8000-0000000000a1', pg_temp.g(6), 'a6a6a6a6-0000-4000-8000-0000000000a1'),
  ('f6f6f6f6-0000-4000-8000-0000000000a2', pg_temp.g(7), 'a6a6a6a6-0000-4000-8000-0000000000a1');
insert into public.ias_records (id, guard_id, filed_by, voided_at) values ('f6f6f6f6-0000-4000-8000-0000000000a3', pg_temp.g(6), 'a6a6a6a6-0000-4000-8000-0000000000a1', now());
set local role authenticated;
select pg_temp.as_user('a6a6a6a6-0000-4000-8000-0000000000c1');
-- the real serialized payload shape: texted / called false, no proof => count 3 (+ the 3rd-day rule is for sick / emergency only), the caller's forged zero and false are overwritten
insert into t_r values ('rbtd_null', pg_temp.sub(pg_temp.mrow(5, 'request_back_to_duty', '{"rbtd_recommendation":"back_to_duty","rbtd_ias_record_id":null,"rbtd_texted_supv":false,"rbtd_called_supv":false,"rbtd_proof_presented_bool":false,
  "rbtd_leave_type":"on_paternity_leave","rbtd_violation_count":0,"rbtd_is_discipline_case":false}')));
insert into t_r values ('rbtd_ias', pg_temp.sub(pg_temp.mrow(6, 'request_back_to_duty', '{"rbtd_recommendation":"back_to_duty","rbtd_ias_record_id":"f6f6f6f6-0000-4000-8000-0000000000a1","rbtd_texted_supv":true,"rbtd_called_supv":true,"rbtd_proof_presented_bool":true}')));
select throws_ok(format('select public.gm_submit_movement(%L::jsonb)', pg_temp.mrow(8, 'request_back_to_duty', '{"rbtd_recommendation":"back_to_duty","rbtd_ias_record_id":"f6f6f6f6-0000-4000-8000-0000000000a2"}')), '22023', null, 'another guard''s IAS record refused');
select throws_ok(format('select public.gm_submit_movement(%L::jsonb)', pg_temp.mrow(8, 'request_back_to_duty', '{"rbtd_recommendation":"back_to_duty","rbtd_ias_record_id":"f6f6f6f6-0000-4000-8000-0000000000a9"}')), '22023', null, 'a missing IAS record refused');
select throws_ok(format('select public.gm_submit_movement(%L::jsonb)', pg_temp.mrow(9, 'request_back_to_duty', '{"rbtd_recommendation":"back_to_duty","rbtd_ias_record_id":"f6f6f6f6-0000-4000-8000-0000000000a3"}')), '22023', null, 'a voided IAS record refused');
-- the one-open-RBTD unique index still raises 23505 (not caught)
select throws_ok(format('select public.gm_submit_movement(%L::jsonb)', pg_temp.mrow(5, 'request_back_to_duty', '{"rbtd_recommendation":"back_to_duty"}')), '23505', null, 'a second open back-to-duty request for the guard: 23505');
select pg_temp.as_user('a6a6a6a6-0000-4000-8000-0000000000c2');
select throws_ok(format('select public.gm_submit_movement(%L::jsonb)', pg_temp.mrow(8, 'request_back_to_duty', '{"rbtd_recommendation":"back_to_duty"}')), '42501', null, 'a supervisor of another detachment: RBTD refused');
select pg_temp.as_user('a6a6a6a6-0000-4000-8000-0000000000a1');
insert into t_r values ('rbtd_admin', pg_temp.sub(pg_temp.mrow(10, 'request_back_to_duty', '{"rbtd_recommendation":"do_not_return"}')));
reset role;
select is((select reply->>'rbtd_violation_count' from t_r where k = 'rbtd_null'), '3', 'a forged rbtd_violation_count 0 is overwritten with the SQL count (catches a trusted caller value)');
select is((select reply->>'rbtd_is_discipline_case' from t_r where k = 'rbtd_null'), 'true', 'a forged rbtd_is_discipline_case false is overwritten');
select is((select rbtd_violation_count from public.guard_movement_reports where id = (select (reply->>'id')::uuid from t_r where k = 'rbtd_null')), 3, 'the stored count is the SQL one');
select is((select rbtd_ias_record_id from public.guard_movement_reports where id = (select (reply->>'id')::uuid from t_r where k = 'rbtd_ias')), 'f6f6f6f6-0000-4000-8000-0000000000a1'::uuid, 'a valid IAS id passes and is stored');
select is((select reply->>'review_status' from t_r where k = 'rbtd_admin'), 'pending', 'an admin''s RBTD is pending');

-- ===== 8. duplicate probe under the lock (Rev 3.4) ======================================================================
-- guard 11: a canonical acknowledged sick leave (older) exists, plus a parked duplicate of it: the new row points at the CANONICAL one, never at the parked one (no chain)
insert into public.guard_movement_reports (id, submitted_by, guard_id, detachment_id, movement_type, effective_date, review_status, created_at) values
  ('f6f6f6f6-0000-4000-8000-0000000000b1', 'a6a6a6a6-0000-4000-8000-0000000000a1', pg_temp.g(11), 'd6d6d6d6-0000-4000-8000-000000000001', 'on_sick_leave', '2026-11-01', 'acknowledged', now() - interval '3 days');
insert into public.guard_movement_reports (id, submitted_by, guard_id, detachment_id, movement_type, effective_date, review_status, duplicate_of, created_at) values
  ('f6f6f6f6-0000-4000-8000-0000000000b2', 'a6a6a6a6-0000-4000-8000-0000000000a1', pg_temp.g(11), 'd6d6d6d6-0000-4000-8000-000000000001', 'on_sick_leave', '2026-11-01', 'needs_review', 'f6f6f6f6-0000-4000-8000-0000000000b1', now() - interval '2 days');
-- guard 12: only a PARKED duplicate exists (its original is cancelled): no canonical row => no duplicate_of, a chain is never written
insert into public.guard_movement_reports (id, submitted_by, guard_id, detachment_id, movement_type, effective_date, review_status, created_at) values
  ('f6f6f6f6-0000-4000-8000-0000000000b3', 'a6a6a6a6-0000-4000-8000-0000000000a1', pg_temp.g(12), 'd6d6d6d6-0000-4000-8000-000000000001', 'on_sick_leave', '2026-11-01', 'cancelled', now() - interval '3 days');
insert into public.guard_movement_reports (id, submitted_by, guard_id, detachment_id, movement_type, effective_date, review_status, duplicate_of, created_at) values
  ('f6f6f6f6-0000-4000-8000-0000000000b4', 'a6a6a6a6-0000-4000-8000-0000000000a1', pg_temp.g(12), 'd6d6d6d6-0000-4000-8000-000000000001', 'on_sick_leave', '2026-11-01', 'needs_review', 'f6f6f6f6-0000-4000-8000-0000000000b3', now() - interval '2 days');
-- guard 13: the same type / date on ANOTHER guard and a different date on this guard: neither is an original
insert into public.guard_movement_reports (id, submitted_by, guard_id, detachment_id, movement_type, effective_date, review_status) values
  ('f6f6f6f6-0000-4000-8000-0000000000b5', 'a6a6a6a6-0000-4000-8000-0000000000a1', pg_temp.g(14), 'd6d6d6d6-0000-4000-8000-000000000001', 'on_sick_leave', '2026-11-01', 'acknowledged'),
  ('f6f6f6f6-0000-4000-8000-0000000000b6', 'a6a6a6a6-0000-4000-8000-0000000000a1', pg_temp.g(13), 'd6d6d6d6-0000-4000-8000-000000000001', 'on_sick_leave', '2026-11-02', 'acknowledged');
set local role authenticated;
select pg_temp.as_user('a6a6a6a6-0000-4000-8000-0000000000c1');
insert into t_r values ('dup', pg_temp.sub(pg_temp.mrow(11, 'on_sick_leave')));
insert into t_r values ('nochain', pg_temp.sub(pg_temp.mrow(12, 'on_sick_leave')));
insert into t_r values ('foreign', pg_temp.sub(pg_temp.mrow(13, 'on_sick_leave')));
select pg_temp.as_user('a6a6a6a6-0000-4000-8000-0000000000a1');
insert into t_r values ('dupnotes', public.gm_submit_movement(pg_temp.mrow(11, 'on_sick_leave', '{"notes":"again"}', 'd6d6d6d6-0000-4000-8000-000000000001')));
reset role;
select is((select reply->>'duplicate_of' from t_r where k = 'dup'), 'f6f6f6f6-0000-4000-8000-0000000000b1', 'a duplicate points at the oldest CANONICAL live match');
select is((select reply->>'review_status' from t_r where k = 'dup'), 'needs_review', 'a duplicate is parked needs_review');
select is((select reply->>'duplicate_of' from t_r where k = 'dupnotes'), 'f6f6f6f6-0000-4000-8000-0000000000b1', 'never the parked duplicate (a chain is never written)');
select is((select reviewer_notes from public.guard_movement_reports where id = (select (reply->>'id')::uuid from t_r where k = 'dupnotes')), 'Auto-detected duplicate guard movement (same guard, type, effective date, and detachment) — parked in Needs Review. Admin to resolve.', 'the parked row carries the standard dup note the function writes itself (R1-B6: the literal of DUP_AUTOFLAG_NOTES)');
select is((select reply->'duplicate_of' from t_r where k = 'nochain'), 'null'::jsonb, 'only a parked twin of a cancelled original: no duplicate_of (no chain)');
select is((select reply->>'review_status' from t_r where k = 'nochain'), 'pending', 'so it files pending');
select is((select reply->'duplicate_of' from t_r where k = 'foreign'), 'null'::jsonb, 'another guard''s row and another date are never chosen as the original');
select is((select count(*)::int from public.guard_movement_reports r where r.duplicate_of is not null and r.id in (select (reply->>'id')::uuid from t_r) and (r.duplicate_of = r.id or r.guard_id <> (select guard_id from public.guard_movement_reports o where o.id = r.duplicate_of))), 0,
          'no row is its own original and none points at another guard''s row');
select is((select count(*)::int from public.guard_movement_reports r join public.guard_movement_reports o on o.id = r.duplicate_of where o.duplicate_of is not null and r.id in (select (reply->>'id')::uuid from t_r)), 0, 'no chain among the rows written');

-- ===== 9. licence hold, in SQL, byte-identical to the note the app wrote =============================================
update public.employees set license_expiry_date = '2020-01-05' where id in (pg_temp.g(15), pg_temp.g(17));
update public.licence_posting_settings set mode = 'enforce';
set local role authenticated;
select pg_temp.as_user('a6a6a6a6-0000-4000-8000-0000000000c1');
insert into t_r values ('hold', pg_temp.sub(pg_temp.mrow(15, 'on_duty_borrowed', '{"borrowed_to_detachment_id":"d6d6d6d6-0000-4000-8000-000000000002"}')));
insert into t_r values ('nohold', pg_temp.sub(pg_temp.mrow(16, 'on_sick_leave')));
reset role;
select is((select reply->>'review_status' from t_r where k = 'hold'), 'needs_review', 'enforce + an expired licence + a posting: held for review');
select is((select reviewer_notes from public.guard_movement_reports where id = (select (reply->>'id')::uuid from t_r where k = 'hold')), 'Licence expired on 5 Jan 2020: held for review. An admin can complete it with a reason.', 'the hold note is exactly the sentence the app wrote');
select is((select reply->'licence_hold' from t_r where k = 'hold'), '{"state":"expired","date":"2020-01-05"}'::jsonb, 'the reply carries the hold');
select is((select reply->>'review_status' from t_r where k = 'nohold'), 'pending', 'a non-posting type is never held');
update public.licence_posting_settings set mode = 'report';
set local role authenticated;
select pg_temp.as_user('a6a6a6a6-0000-4000-8000-0000000000c1');
select is((pg_temp.sub(pg_temp.mrow(17, 'on_duty_borrowed', '{"borrowed_to_detachment_id":"d6d6d6d6-0000-4000-8000-000000000002","notes":"report mode"}'))->>'review_status'), 'pending', 'report mode never holds');
reset role;

-- ===== 10. supervisor type list: SQL = the 12 types of SUPERVISOR_FILABLE_MOVEMENT_TYPES (the vitest pins TS = this SQL) =====
select is((select array_agg(t order by t) from unnest(array['on_sick_leave', 'on_emergency_leave', 'on_educational_leave', 'on_paternity_leave', 'on_maternity_leave', 'on_201_completion_leave', 'on_training_leave', 'under_investigation', 'awol_confirmed', 'on_duty_borrowed', 'request_back_to_duty', 'backout', 'on_vacation_leave', 'assignment_order', 'resigned', 'new_guard', 'suspended', 'swap_day_off', 'for_interview', 'awol_permanent', 'dismissed', 'deceased', 'awol_unverified', 'awol_notice_sent', 'for_ojt', 'reserve', 'floating', 'quarantine', 'on_lockdown', 'no_transportation', 'consecutive_day_off']) t where public.gm_supervisor_filable_type(t)),
          array['awol_confirmed', 'backout', 'on_201_completion_leave', 'on_duty_borrowed', 'on_educational_leave', 'on_emergency_leave', 'on_maternity_leave', 'on_paternity_leave', 'on_sick_leave', 'on_training_leave', 'request_back_to_duty', 'under_investigation'], 'the SQL supervisor-filable list is the 12 types');

-- ===== 11. _gm_rbtd_discipline parity with the TS functions on a shared case table =====================================
-- RBTD-CASES-BEGIN (lib/movements/__tests__/file-input-columns.test.ts reads exactly this literal and checks each case against countRbtdViolations / mapLeaveTypeForCompliance / rbtdLeaveDurationDays)
create temp table t_cases as select ord::int as ord, c from jsonb_array_elements($cases$[
  {"name":"clean sick leave, 2 days","row":{"rbtd_leave_type":"on_sick_leave","rbtd_texted_supv":true,"rbtd_called_supv":true,"rbtd_proof_presented_bool":true,"rbtd_third_day_update_count":0,"rbtd_leave_start":"2026-10-01","rbtd_leave_end":"2026-10-03"},"prior_awol":false,"expect":{"rbtd_violation_count":0,"rbtd_is_discipline_case":false}},
  {"name":"sick leave 3 days, no 3rd-day update","row":{"rbtd_leave_type":"on_sick_leave","rbtd_texted_supv":true,"rbtd_called_supv":true,"rbtd_proof_presented_bool":true,"rbtd_third_day_update_count":0,"rbtd_leave_start":"2026-10-01","rbtd_leave_end":"2026-10-04"},"prior_awol":false,"expect":{"rbtd_violation_count":1,"rbtd_is_discipline_case":true}},
  {"name":"sick leave 3 days, one update","row":{"rbtd_leave_type":"on_sick_leave","rbtd_texted_supv":true,"rbtd_called_supv":true,"rbtd_proof_presented_bool":true,"rbtd_third_day_update_count":1,"rbtd_leave_start":"2026-10-01","rbtd_leave_end":"2026-10-04"},"prior_awol":false,"expect":{"rbtd_violation_count":0,"rbtd_is_discipline_case":false}},
  {"name":"sick leave 9 days, 2 of 3 updates","row":{"rbtd_leave_type":"on_sick_leave","rbtd_texted_supv":true,"rbtd_called_supv":true,"rbtd_proof_presented_bool":true,"rbtd_third_day_update_count":2,"rbtd_leave_start":"2026-10-01","rbtd_leave_end":"2026-10-10"},"prior_awol":false,"expect":{"rbtd_violation_count":1,"rbtd_is_discipline_case":true}},
  {"name":"emergency leave 6 days, 2 updates","row":{"rbtd_leave_type":"on_emergency_leave","rbtd_texted_supv":true,"rbtd_called_supv":true,"rbtd_proof_presented_bool":true,"rbtd_third_day_update_count":2,"rbtd_leave_start":"2026-10-01","rbtd_leave_end":"2026-10-07"},"prior_awol":false,"expect":{"rbtd_violation_count":0,"rbtd_is_discipline_case":false}},
  {"name":"paternity 9 days: the 3rd-day rule is skipped","row":{"rbtd_leave_type":"on_paternity_leave","rbtd_texted_supv":true,"rbtd_called_supv":true,"rbtd_proof_presented_bool":true,"rbtd_third_day_update_count":0,"rbtd_leave_start":"2026-10-01","rbtd_leave_end":"2026-10-10"},"prior_awol":false,"expect":{"rbtd_violation_count":0,"rbtd_is_discipline_case":false}},
  {"name":"sick leave, no end date: duration unknown (0)","row":{"rbtd_leave_type":"on_sick_leave","rbtd_texted_supv":true,"rbtd_called_supv":true,"rbtd_proof_presented_bool":true,"rbtd_third_day_update_count":0,"rbtd_leave_start":"2026-10-01"},"prior_awol":false,"expect":{"rbtd_violation_count":0,"rbtd_is_discipline_case":false}},
  {"name":"nothing true, sick 3 days: all four","row":{"rbtd_leave_type":"on_sick_leave","rbtd_texted_supv":false,"rbtd_called_supv":false,"rbtd_proof_presented_bool":false,"rbtd_third_day_update_count":0,"rbtd_leave_start":"2026-10-01","rbtd_leave_end":"2026-10-04"},"prior_awol":false,"expect":{"rbtd_violation_count":4,"rbtd_is_discipline_case":true}},
  {"name":"prior AWOL alone makes a discipline case","row":{"rbtd_leave_type":"on_sick_leave","rbtd_texted_supv":true,"rbtd_called_supv":true,"rbtd_proof_presented_bool":true,"rbtd_leave_start":"2026-10-01","rbtd_leave_end":"2026-10-02"},"prior_awol":true,"expect":{"rbtd_violation_count":0,"rbtd_is_discipline_case":true}},
  {"name":"no leave type, only the text missing","row":{"rbtd_texted_supv":false,"rbtd_called_supv":true,"rbtd_proof_presented_bool":true},"prior_awol":false,"expect":{"rbtd_violation_count":1,"rbtd_is_discipline_case":true}},
  {"name":"same-day sick leave counts as 1 day","row":{"rbtd_leave_type":"on_sick_leave","rbtd_texted_supv":true,"rbtd_called_supv":true,"rbtd_proof_presented_bool":true,"rbtd_third_day_update_count":0,"rbtd_leave_start":"2026-10-01","rbtd_leave_end":"2026-10-01"},"prior_awol":false,"expect":{"rbtd_violation_count":0,"rbtd_is_discipline_case":false}},
  {"name":"end before start counts as 1 day","row":{"rbtd_leave_type":"on_sick_leave","rbtd_texted_supv":true,"rbtd_called_supv":true,"rbtd_proof_presented_bool":true,"rbtd_third_day_update_count":0,"rbtd_leave_start":"2026-10-05","rbtd_leave_end":"2026-10-01"},"prior_awol":false,"expect":{"rbtd_violation_count":0,"rbtd_is_discipline_case":false}},
  {"name":"a null flag counts as not done","row":{"rbtd_leave_type":"on_sick_leave","rbtd_texted_supv":null,"rbtd_called_supv":true,"rbtd_proof_presented_bool":true,"rbtd_third_day_update_count":null,"rbtd_leave_start":"2026-10-01","rbtd_leave_end":"2026-10-02"},"prior_awol":false,"expect":{"rbtd_violation_count":1,"rbtd_is_discipline_case":true}}
]$cases$::jsonb) with ordinality as t(c, ord);
-- RBTD-CASES-END
insert into public.employees (id, employee_type, status, detachment_id)
  select pg_temp.g(200 + ord), 'guard', 'on_duty', 'd6d6d6d6-0000-4000-8000-000000000001' from t_cases;
insert into public.guard_movement_reports (submitted_by, guard_id, detachment_id, movement_type, effective_date, review_status)
  select 'a6a6a6a6-0000-4000-8000-0000000000a1', pg_temp.g(200 + ord), 'd6d6d6d6-0000-4000-8000-000000000001', 'awol_confirmed', '2026-09-01', 'acknowledged' from t_cases where (c->>'prior_awol')::boolean;
-- an awol_confirmed that is NOT acknowledged is no prior AWOL
insert into public.employees (id, employee_type, status, detachment_id) values (pg_temp.g(250), 'guard', 'on_duty', 'd6d6d6d6-0000-4000-8000-000000000001');
insert into public.guard_movement_reports (submitted_by, guard_id, detachment_id, movement_type, effective_date, review_status)
  values ('a6a6a6a6-0000-4000-8000-0000000000a1', pg_temp.g(250), 'd6d6d6d6-0000-4000-8000-000000000001', 'awol_confirmed', '2026-09-01', 'pending');
select is(public._gm_rbtd_discipline(jsonb_build_object('guard_id', pg_temp.g(200 + ord)) || (c->'row')), c->'expect', 'parity: ' || (c->>'name')) from t_cases order by ord;
select is(public._gm_rbtd_discipline(jsonb_build_object('guard_id', pg_temp.g(250), 'rbtd_texted_supv', true, 'rbtd_called_supv', true, 'rbtd_proof_presented_bool', true)),
          '{"rbtd_violation_count":0,"rbtd_is_discipline_case":false}'::jsonb, 'a pending awol_confirmed is not a prior AWOL');

-- ===== 12. round-1 fixes ================================================================================================
create extension if not exists pgrowlocks with schema extensions;
create temp table t_n(k text primary key, n int);
grant all on t_n to authenticated;

-- R1-B2 + R1-B3: guard 18 has a live original whose created_at is the transaction start (what a row written by an EARLIER-started transaction looks like).
insert into public.guard_movement_reports (id, submitted_by, guard_id, detachment_id, movement_type, effective_date, review_status) values
  ('f6f6f6f6-0000-4000-8000-0000000000c1', 'a6a6a6a6-0000-4000-8000-0000000000a1', pg_temp.g(18), 'd6d6d6d6-0000-4000-8000-000000000001', 'on_sick_leave', '2026-11-01', 'acknowledged');
set local role authenticated;
select pg_temp.as_user('a6a6a6a6-0000-4000-8000-0000000000c1');
insert into t_r values ('dup18', pg_temp.sub(pg_temp.mrow(18, 'on_sick_leave')));
reset role;
select ok((select d.created_at > o.created_at from public.guard_movement_reports d, public.guard_movement_reports o
            where d.id = (select (reply->>'id')::uuid from t_r where k = 'dup18') and o.id = 'f6f6f6f6-0000-4000-8000-0000000000c1'),
          'R1-B2: a submission is stamped with the clock at the insert, so a duplicate never sorts before the original it follows (catches the transaction-start default)');
select ok(exists (select 1 from extensions.pgrowlocks('public.guard_movement_reports') l
                   where l.locked_row = (select ctid from public.guard_movement_reports where id = 'f6f6f6f6-0000-4000-8000-0000000000c1') and 'For Share' = any (l.modes)),
          'R1-B3: the original the probe selected is held FOR SHARE (catches a plain SELECT: a concurrent edit of its date would go unnoticed)');

-- R1-B1: the leave facts of a back-to-duty request come from the guard's active leave and its leave_3rd_day_status rows, never from the caller.
-- guard 20: an active 6-day sick leave with NO third-day update; guard 21: the same with two; guard 22: the leave was closed by a later acknowledged AWOL.
insert into public.guard_movement_reports (id, submitted_by, guard_id, detachment_id, movement_type, effective_date, expected_return, review_status, created_at) values
  ('f6f6f6f6-0000-4000-8000-0000000000d1', 'a6a6a6a6-0000-4000-8000-0000000000a1', pg_temp.g(20), 'd6d6d6d6-0000-4000-8000-000000000001', 'on_sick_leave', '2026-10-01', '2026-10-07', 'acknowledged', now() - interval '5 days'),
  ('f6f6f6f6-0000-4000-8000-0000000000d2', 'a6a6a6a6-0000-4000-8000-0000000000a1', pg_temp.g(21), 'd6d6d6d6-0000-4000-8000-000000000001', 'on_sick_leave', '2026-10-01', '2026-10-07', 'acknowledged', now() - interval '5 days'),
  ('f6f6f6f6-0000-4000-8000-0000000000d3', 'a6a6a6a6-0000-4000-8000-0000000000a1', pg_temp.g(22), 'd6d6d6d6-0000-4000-8000-000000000001', 'on_sick_leave', '2026-10-01', '2026-10-07', 'acknowledged', now() - interval '5 days');
insert into public.guard_movement_reports (submitted_by, guard_id, detachment_id, movement_type, effective_date, review_status, created_at)
  values ('a6a6a6a6-0000-4000-8000-0000000000a1', pg_temp.g(22), 'd6d6d6d6-0000-4000-8000-000000000001', 'awol_confirmed', '2026-10-08', 'acknowledged', now() - interval '4 days');
insert into public.leave_3rd_day_status (guard_id, submitted_by, leave_type, report_date, parent_movement_id)
  select pg_temp.g(21), 'a6a6a6a6-0000-4000-8000-0000000000a1', 'sick', d, 'f6f6f6f6-0000-4000-8000-0000000000d2' from (values ('2026-10-03'::date), ('2026-10-06'::date)) as v(d);
set local role authenticated;
select pg_temp.as_user('a6a6a6a6-0000-4000-8000-0000000000c1');
insert into t_r values ('b1_short', pg_temp.sub(pg_temp.mrow(20, 'request_back_to_duty',
  '{"rbtd_recommendation":"back_to_duty","rbtd_texted_supv":true,"rbtd_called_supv":true,"rbtd_proof_presented_bool":true,"rbtd_leave_type":"on_paternity_leave","rbtd_leave_start":"2026-10-01","rbtd_leave_end":"2026-10-02","rbtd_third_day_update_count":2}')));
insert into t_r values ('b1_full', pg_temp.sub(pg_temp.mrow(21, 'request_back_to_duty',
  '{"rbtd_recommendation":"back_to_duty","rbtd_texted_supv":true,"rbtd_called_supv":true,"rbtd_proof_presented_bool":true,"rbtd_third_day_update_count":0}')));
insert into t_r values ('b1_closed', pg_temp.sub(pg_temp.mrow(22, 'request_back_to_duty',
  '{"rbtd_recommendation":"back_to_duty","rbtd_texted_supv":true,"rbtd_called_supv":true,"rbtd_proof_presented_bool":true,"rbtd_leave_type":"on_sick_leave","rbtd_leave_start":"2026-10-01","rbtd_leave_end":"2026-10-07","rbtd_third_day_update_count":2}')));
reset role;
select is((select (reply->>'rbtd_violation_count') || '/' || (reply->>'rbtd_is_discipline_case') from t_r where k = 'b1_short'), '1/true',
          'R1-B1: a forged update count of 2 (and a forged leave type and dates) cannot clear the third-day shortfall of the real 6-day sick leave');
select is((select (rbtd_leave_type, rbtd_leave_end::text, rbtd_third_day_update_count)::text from public.guard_movement_reports where id = (select (reply->>'id')::uuid from t_r where k = 'b1_short')),
          '(on_sick_leave,2026-10-07,0)', 'R1-B1: the stored leave facts are the leave''s own, the caller''s values are overwritten');
select is((select (reply->>'rbtd_violation_count') || '/' || (reply->>'rbtd_is_discipline_case') from t_r where k = 'b1_full'), '0/false',
          'R1-B1: the two recorded third-day updates count (a forged zero does not create a shortfall)');
select is((select (rbtd_leave_type is null and rbtd_leave_end is null and rbtd_third_day_update_count is null)::text from public.guard_movement_reports where id = (select (reply->>'id')::uuid from t_r where k = 'b1_closed')),
          'true', 'R1-B1: a leave already closed by a later acknowledged movement is no active leave: the caller''s leave facts are dropped');

-- R1-B4: the type-specific rules of parseMovementPayload (supervisor c1; every refusal writes nothing)
set local role authenticated;
select pg_temp.as_user('a6a6a6a6-0000-4000-8000-0000000000c1');
select throws_ok(format('select public.gm_submit_movement(%L::jsonb)', pg_temp.mrow(23, 'on_sick_leave', '{"expected_return":null}')), '22023', null, 'R1-B4: a sick leave without an end date is refused');
select throws_ok(format('select public.gm_submit_movement(%L::jsonb)', pg_temp.mrow(23, 'on_sick_leave', '{"expected_return":"2026-10-30"}')), '22023', null, 'R1-B4: an end date before the start date is refused');
select throws_ok(format('select public.gm_submit_movement(%L::jsonb)', pg_temp.mrow(23, 'on_paternity_leave', '{"expected_return":"2026-11-08"}')), '22023', null, 'R1-B4: 8 days of paternity leave are refused (cap 7)');
select throws_ok(format('select public.gm_submit_movement(%L::jsonb)', pg_temp.mrow(24, 'on_maternity_leave', jsonb_build_object('expected_return', (date '2026-11-01' + 105)::text))), '22023', null, 'R1-B4: 106 days of maternity leave are refused (cap 105)');
select throws_ok(format('select public.gm_submit_movement(%L::jsonb)', pg_temp.mrow(25, 'request_back_to_duty')), '22023', null, 'R1-B4: a back-to-duty request without a recommendation is refused');
select lives_ok(format('select public.gm_submit_movement(%L::jsonb)', pg_temp.mrow(23, 'on_paternity_leave', '{"expected_return":"2026-11-07"}')), 'R1-B4: exactly 7 days of paternity leave pass (control)');
reset role;
select is((select count(*)::int from public.guard_movement_reports where guard_id in (pg_temp.g(24), pg_temp.g(25))), 0, 'R1-B4: the incomplete requests wrote nothing (no open back-to-duty slot is held)');

-- R1-B5: the admin's Deployment edit right is checked again under the guard lock (a revocation that commits during the lock wait cannot be driven from one session: the source is pinned)
select ok((select (length(prosrc) - length(replace(prosrc, '_gm_require(''deployment_edit'')', ''))) / length('_gm_require(''deployment_edit'')') >= 2 from pg_proc where oid = 'public.gm_submit_movement(jsonb)'::regprocedure),
          'R1-B5: _gm_require(deployment_edit) runs before AND after the guard lock');

-- R1-B6: the function takes no note argument (the standard duplicate note is its own literal, asserted in section 8)
select is((select pronargs::int from pg_proc where oid = 'public.gm_submit_movement(jsonb)'::regprocedure), 1, 'R1-B6: one argument, no caller-supplied note');

-- R1-B7: the movement_submit quota is consumed inside the function, once per filing
insert into t_n select 'before', coalesce((select b.count from public.rate_limit_buckets b where b.bucket_key = 'movement_submit:user:a6a6a6a6-0000-4000-8000-0000000000c1' order by b.window_start desc limit 1), 0);
set local role authenticated;
select pg_temp.as_user('a6a6a6a6-0000-4000-8000-0000000000c1');
insert into t_r values ('q1', pg_temp.sub(pg_temp.mrow(26, 'on_sick_leave')));
reset role;
insert into t_n select 'after', (select b.count from public.rate_limit_buckets b where b.bucket_key = 'movement_submit:user:a6a6a6a6-0000-4000-8000-0000000000c1' order by b.window_start desc limit 1);
select is((select a.n - b.n from t_n a, t_n b where a.k = 'after' and b.k = 'before'), 1, 'R1-B7: one filing spends exactly one movement_submit token (catches a missing or doubled count)');
update public.rate_limit_buckets set count = 300 where bucket_key = 'movement_submit:user:a6a6a6a6-0000-4000-8000-0000000000c1';
set local role authenticated;
select pg_temp.as_user('a6a6a6a6-0000-4000-8000-0000000000c1');
select throws_ok(format('select public.gm_submit_movement(%L::jsonb)', pg_temp.mrow(27, 'on_sick_leave')), '54000', 'rate_limited', 'R1-B7: a supervisor whose quota is spent is refused 54000 rate_limited (deny)');
select pg_temp.as_user('a6a6a6a6-0000-4000-8000-0000000000a1');
select lives_ok(format('select public.gm_submit_movement(%L::jsonb)', pg_temp.mrow(27, 'on_sick_leave')), 'R1-B7: the quota is per user: another user still files (allow control)');
reset role;
select is((select count(*)::int from public.guard_movement_reports where guard_id = pg_temp.g(27) and submitted_by = 'a6a6a6a6-0000-4000-8000-0000000000c1'), 0, 'R1-B7: the refused call wrote nothing');

select pg_temp.mk(g) from generate_series(301, 308) g;
-- ===== 13. round-2 fixes ================================================================================================
-- All six leaves below are 2026-10-01 .. 2026-10-07 sick leave (6 days: 2 third-day updates required); the request answers texted / called / proof true, so the count is the third-day shortfall alone.
-- R2-B1: guard 301 holds a FLAGGED leave that is still applied; guard 302 a flagged leave that never applied (a legacy row). R2-B2: guard 303's leave was filed first, applied last; guard 304's closer was filed first, applied last.
-- R2-B3: guard 305's leave has two third-day rows that name guard 306.
insert into public.guard_movement_reports (id, submitted_by, guard_id, detachment_id, movement_type, effective_date, expected_return, review_status, applied_to_status, created_at) values
  ('f6f6f6f6-0000-4000-8000-0000000000e1', 'a6a6a6a6-0000-4000-8000-0000000000a1', pg_temp.g(301), 'd6d6d6d6-0000-4000-8000-000000000001', 'on_sick_leave', '2026-10-01', '2026-10-07', 'flagged', true,  now() - interval '5 days'),
  ('f6f6f6f6-0000-4000-8000-0000000000e2', 'a6a6a6a6-0000-4000-8000-0000000000a1', pg_temp.g(302), 'd6d6d6d6-0000-4000-8000-000000000001', 'on_sick_leave', '2026-10-01', '2026-10-07', 'flagged', false, now() - interval '5 days'),
  ('f6f6f6f6-0000-4000-8000-0000000000e3', 'a6a6a6a6-0000-4000-8000-0000000000a1', pg_temp.g(303), 'd6d6d6d6-0000-4000-8000-000000000001', 'on_sick_leave', '2026-10-01', '2026-10-07', 'acknowledged', false, now() - interval '5 days');
-- guard 303: the assignment order was filed AFTER the leave but applied BEFORE it (the leave is applied last, below)
insert into public.guard_movement_reports (submitted_by, guard_id, detachment_id, movement_type, effective_date, review_status, applied_to_status, created_at)
  values ('a6a6a6a6-0000-4000-8000-0000000000a1', pg_temp.g(303), 'd6d6d6d6-0000-4000-8000-000000000001', 'assignment_order', '2026-10-02', 'acknowledged', true, now() - interval '4 days');
update public.guard_movement_reports set applied_to_status = true where id = 'f6f6f6f6-0000-4000-8000-0000000000e3';
-- guard 304: the leave is applied first, the assignment order (filed BEFORE the leave) is applied after it
insert into public.guard_movement_reports (id, submitted_by, guard_id, detachment_id, movement_type, effective_date, expected_return, review_status, applied_to_status, created_at) values
  ('f6f6f6f6-0000-4000-8000-0000000000e4', 'a6a6a6a6-0000-4000-8000-0000000000a1', pg_temp.g(304), 'd6d6d6d6-0000-4000-8000-000000000001', 'on_sick_leave', '2026-10-01', '2026-10-07', 'acknowledged', true, now() - interval '4 days');
insert into public.guard_movement_reports (submitted_by, guard_id, detachment_id, movement_type, effective_date, review_status, applied_to_status, created_at)
  values ('a6a6a6a6-0000-4000-8000-0000000000a1', pg_temp.g(304), 'd6d6d6d6-0000-4000-8000-000000000001', 'assignment_order', '2026-10-08', 'acknowledged', true, now() - interval '5 days');
insert into public.guard_movement_reports (id, submitted_by, guard_id, detachment_id, movement_type, effective_date, expected_return, review_status, created_at) values
  ('f6f6f6f6-0000-4000-8000-0000000000e5', 'a6a6a6a6-0000-4000-8000-0000000000a1', pg_temp.g(305), 'd6d6d6d6-0000-4000-8000-000000000001', 'on_sick_leave', '2026-10-01', '2026-10-07', 'acknowledged', now() - interval '5 days');
select set_config('request.jwt.claims', '', true);   -- no session claim left over from the steps above: this is the owner's write
-- two third-day rows of ANOTHER guard (306) that name guard 305's leave as their parent (written as the owner: the new-writes trigger passes an absent claim, as the existing parent guard does)
insert into public.leave_3rd_day_status (id, guard_id, submitted_by, leave_type, report_date, parent_movement_id)
  select ('f6f6f6f6-0000-4000-8000-0000000000f' || n)::uuid, pg_temp.g(306), 'a6a6a6a6-0000-4000-8000-0000000000a1', 'sick', ('2026-10-0' || (n + 2))::date, 'f6f6f6f6-0000-4000-8000-0000000000e5' from generate_series(1, 2) n;
update public.rate_limit_buckets set count = 0 where bucket_key = 'movement_submit:user:a6a6a6a6-0000-4000-8000-0000000000c1';   -- section 12 spent this supervisor's quota
-- R3-B1: guard 307's sick leave is closed by an assignment order recorded the way the admin filing path records it: 'deployed', applied, applied after the leave.
-- R3-B2: guard 308 has two applied leaves: a 6-day sick leave filed FIRST and applied LAST, a 2-day emergency leave filed later and applied first (the guard's status follows the sick leave).
insert into public.guard_movement_reports (id, submitted_by, guard_id, detachment_id, movement_type, effective_date, expected_return, review_status, applied_to_status, created_at) values
  ('f6f6f6f6-0000-4000-8000-0000000000e7', 'a6a6a6a6-0000-4000-8000-0000000000a1', pg_temp.g(307), 'd6d6d6d6-0000-4000-8000-000000000001', 'on_sick_leave', '2026-10-01', '2026-10-07', 'acknowledged', true, now() - interval '5 days');
insert into public.guard_movement_reports (submitted_by, guard_id, detachment_id, movement_type, effective_date, review_status, applied_to_status, created_at)
  values ('a6a6a6a6-0000-4000-8000-0000000000a1', pg_temp.g(307), 'd6d6d6d6-0000-4000-8000-000000000001', 'assignment_order', '2026-10-08', 'deployed', true, now() - interval '4 days');
insert into public.guard_movement_reports (id, submitted_by, guard_id, detachment_id, movement_type, effective_date, expected_return, review_status, applied_to_status, created_at) values
  ('f6f6f6f6-0000-4000-8000-0000000000e8', 'a6a6a6a6-0000-4000-8000-0000000000a1', pg_temp.g(308), 'd6d6d6d6-0000-4000-8000-000000000001', 'on_sick_leave', '2026-10-01', '2026-10-07', 'acknowledged', false, now() - interval '5 days'),
  ('f6f6f6f6-0000-4000-8000-0000000000e9', 'a6a6a6a6-0000-4000-8000-0000000000a1', pg_temp.g(308), 'd6d6d6d6-0000-4000-8000-000000000001', 'on_emergency_leave', '2026-10-01', '2026-10-03', 'acknowledged', true, now() - interval '4 days');
update public.guard_movement_reports set applied_to_status = true where id = 'f6f6f6f6-0000-4000-8000-0000000000e8';
set local role authenticated;
select pg_temp.as_user('a6a6a6a6-0000-4000-8000-0000000000c1');
insert into t_r select 'r2_' || n, pg_temp.sub(pg_temp.mrow(n, 'request_back_to_duty', '{"rbtd_recommendation":"back_to_duty","rbtd_texted_supv":true,"rbtd_called_supv":true,"rbtd_proof_presented_bool":true}')) from generate_series(301, 305) n;
insert into t_r select 'r3_' || n, pg_temp.sub(pg_temp.mrow(n, 'request_back_to_duty', '{"rbtd_recommendation":"back_to_duty","rbtd_texted_supv":true,"rbtd_called_supv":true,"rbtd_proof_presented_bool":true}')) from generate_series(307, 308) n;
reset role;
select is((select (reply->>'rbtd_violation_count') || '/' || (reply->>'rbtd_is_discipline_case') from t_r where k = 'r2_301'), '1/true',
          'R2-B1 allow: a flagged leave that is still applied is the active leave (its 6 days need 2 third-day updates; catches a lookup on acknowledged alone: no leave, count 0)');
select is((select (rbtd_leave_type is null and rbtd_third_day_update_count is null)::text from public.guard_movement_reports where id = (select (reply->>'id')::uuid from t_r where k = 'r2_302')), 'true',
          'R2-B1 deny: a flagged leave that never applied (a legacy row) is no active leave');
select is((select (reply->>'rbtd_violation_count') || '/' || (reply->>'rbtd_is_discipline_case') from t_r where k = 'r2_303'), '1/true',
          'R2-B2 allow: an assignment order filed after the leave but applied BEFORE it does not close it (catches a created_at comparison)');
select is((select (rbtd_leave_type is null and rbtd_third_day_update_count is null)::text from public.guard_movement_reports where id = (select (reply->>'id')::uuid from t_r where k = 'r2_304')), 'true',
          'R2-B2 deny: an assignment order filed before the leave but applied AFTER it closes it');
select is((select (reply->>'rbtd_violation_count') || '/' || (reply->>'rbtd_is_discipline_case') from t_r where k = 'r2_305'), '1/true',
          'R2-B3: two third-day rows that name another guard do not count toward the leave (the shortfall stands; catches a count by parent alone)');
select is((select (rbtd_leave_type is null and rbtd_third_day_update_count is null)::text from public.guard_movement_reports where id = (select (reply->>'id')::uuid from t_r where k = 'r3_307')), 'true',
          'R3-B1 deny: an assignment order recorded as deployed (the admin filing path) closes the leave (catches a closer rule that reads acknowledged alone: the old leave would stay active)');
select is((select (reply->>'rbtd_violation_count') || '/' || (select rbtd_leave_type from public.guard_movement_reports where id = (reply->>'id')::uuid) from t_r where k = 'r3_308'), '1/on_sick_leave',
          'R3-B2 allow: of two applied leaves the one applied LAST supplies the facts although it was filed first (6 days, 2 updates needed; catches a created_at pick: the emergency leave, 0 violations)');

-- R2-B3: the write rule (new writes only). Guard 305 files under its own leave; a row naming the wrong guard is refused; a row of the right guard passes.
set local role authenticated;
select pg_temp.as_user('a6a6a6a6-0000-4000-8000-0000000000c1');
select throws_ok($q$insert into public.leave_3rd_day_status (guard_id, submitted_by, leave_type, report_date, parent_movement_id) values ('e6e6e6e6-0000-4000-8000-000000000306', 'a6a6a6a6-0000-4000-8000-0000000000c1', 'sick', '2026-10-05', 'f6f6f6f6-0000-4000-8000-0000000000e5')$q$,
  '23514', 'A 3rd-day update must name the guard of its parent movement.', 'R2-B3 deny: a third-day row naming another guard than its parent movement''s is refused on insert');
select lives_ok($q$insert into public.leave_3rd_day_status (id, guard_id, submitted_by, leave_type, report_date, parent_movement_id) values ('f6f6f6f6-0000-4000-8000-0000000000f9', 'e6e6e6e6-0000-4000-8000-000000000305', 'a6a6a6a6-0000-4000-8000-0000000000c1', 'sick', '2026-10-05', 'f6f6f6f6-0000-4000-8000-0000000000e5')$q$,
  'R2-B3 allow: a third-day row of the parent movement''s own guard is accepted (the app''s writers always pass the guard of the leave they link)');
select throws_ok($q$update public.leave_3rd_day_status set guard_id = 'e6e6e6e6-0000-4000-8000-000000000306' where id = 'f6f6f6f6-0000-4000-8000-0000000000f9'$q$,
  '23514', 'A 3rd-day update must name the guard of its parent movement.', 'R2-B3 deny: moving a third-day row to another guard than its parent''s is refused on update');
select lives_ok($q$update public.leave_3rd_day_status set condition_update = 'recovering' where id = 'f6f6f6f6-0000-4000-8000-0000000000f1'$q$,
  'R2-B3: an existing row that already names the wrong guard stays editable in its other columns (new writes only; existing rows are not touched)');
reset role;
select is((select count(*)::int from public.leave_3rd_day_status where parent_movement_id = 'f6f6f6f6-0000-4000-8000-0000000000e5'), 3, 'R2-B3: the refused writes left nothing behind (two old rows and the one accepted)');

-- R3-F1: the form reads the active leave through gm_rbtd_active_leave (DEFINER, gated like the filing): the same answer for a supervisor and an admin, and nothing for anyone who may not file back-to-duty for the guard.
select ok(has_function_privilege('authenticated', 'public.gm_rbtd_active_leave(uuid)', 'EXECUTE') and not has_function_privilege('anon', 'public.gm_rbtd_active_leave(uuid)', 'EXECUTE')
          and not has_function_privilege('public', 'public.gm_rbtd_active_leave(uuid)', 'EXECUTE') and (select prosecdef and 'search_path=public, pg_temp' = any (proconfig) from pg_proc where oid = 'public.gm_rbtd_active_leave(uuid)'::regprocedure),
          'R3-F1: gm_rbtd_active_leave is DEFINER with a pinned search_path, executable by authenticated and not by anon or PUBLIC');
set local role authenticated;
select pg_temp.as_user('a6a6a6a6-0000-4000-8000-0000000000c1');
select is((select (public.gm_rbtd_active_leave(pg_temp.g(308)))->>'id'), 'f6f6f6f6-0000-4000-8000-0000000000e8',
          'R3-F1 allow: the supervisor of the guard''s store reads the active leave (the sick leave, applied last: the order the server derived, whatever the supervisor can read of the audit)');
select is((select (select array_agg(k order by k) from jsonb_object_keys(public.gm_rbtd_active_leave(pg_temp.g(308))) k)::text), '{detachment_id,effective_date,expected_return,id,movement_type,scr_called_at,scr_called_attachment_url,scr_called_person,scr_called_supv,scr_proof_attachment_url,scr_proof_presented,scr_texted_at,scr_texted_attachment_url,scr_texted_person,scr_texted_supv}',
          'R3-F1: only the leave fields the form needs come back');
select pg_temp.as_user('a6a6a6a6-0000-4000-8000-0000000000c2');
select throws_ok($q$select public.gm_rbtd_active_leave('e6e6e6e6-0000-4000-8000-000000000308')$q$, '42501', null, 'R3-F1 deny: a supervisor of another store gets no leave of this guard');
select pg_temp.as_user('a6a6a6a6-0000-4000-8000-0000000000a2');
select throws_ok($q$select public.gm_rbtd_active_leave('e6e6e6e6-0000-4000-8000-000000000308')$q$, '42501', null, 'R3-F1 deny: an admin without Deployment edit gets no leave of this guard');
select pg_temp.as_user('a6a6a6a6-0000-4000-8000-0000000000a1');
select is((select (public.gm_rbtd_active_leave(pg_temp.g(308)))->>'id'), 'f6f6f6f6-0000-4000-8000-0000000000e8', 'R3-F1 allow: an admin with Deployment edit reads the same leave');
reset role;
set local role anon;
select throws_ok($q$select public.gm_rbtd_active_leave('e6e6e6e6-0000-4000-8000-000000000308')$q$, '42501', null, 'R3-F1 deny: anon cannot call it');
reset role;

-- R4-B1: the screening details (scr_*) go only to a caller who could read the leave row under "gmv: read scoped"; the dates go to every allowed caller. The leave (filed by the admin at D1) carries a contact name;
-- the supervisor of D1 reads the row, so gets it; once the guard is moved to D2, D2's supervisor passes the filing gate but could not read a D1 row: dates and the three yes/no answers yes (R5-B2), names / times / attachments no.
reset role;
update public.guard_movement_reports set scr_texted_supv = true, scr_texted_person = 'Pgtap Contact' where id = 'f6f6f6f6-0000-4000-8000-0000000000e8';
set local role authenticated;
select pg_temp.as_user('a6a6a6a6-0000-4000-8000-0000000000c1');
select is((public.gm_rbtd_active_leave(pg_temp.g(308)))->>'scr_texted_person', 'Pgtap Contact', 'R4-B1 allow: the supervisor of the leave''s own detachment gets the screening details');
reset role;
update public.employees set detachment_id = 'd6d6d6d6-0000-4000-8000-000000000002' where id = pg_temp.g(308);
set local role authenticated;
select pg_temp.as_user('a6a6a6a6-0000-4000-8000-0000000000c2');
select is((select array_agg(k order by k) from jsonb_object_keys(public.gm_rbtd_active_leave(pg_temp.g(308))) k), array['detachment_id','effective_date','expected_return','id','movement_type','scr_called_supv','scr_proof_presented','scr_texted_supv'],
          'R4-B1, R5-B2 deny: the supervisor of the guard''s current detachment, who could not read a leave filed at another detachment, gets the dates and the three yes/no answers, and no name, time or attachment');
-- R5-B2 (catches withholding the answers: the form would leave texted at false and the server would count a violation for a leave that recorded yes)
select is((public.gm_rbtd_active_leave(pg_temp.g(308)))->>'scr_texted_supv', 'true', 'R5-B2 allow: that supervisor gets the recorded yes, not a missing answer');
select is((public.gm_rbtd_active_leave(pg_temp.g(308)))->>'id', 'f6f6f6f6-0000-4000-8000-0000000000e8', 'R4-B1 allow: that supervisor still gets the leave itself (the server and the form need it)');
select pg_temp.as_user('a6a6a6a6-0000-4000-8000-0000000000a1');
select is((public.gm_rbtd_active_leave(pg_temp.g(308)))->>'scr_texted_person', 'Pgtap Contact', 'R4-B1 allow: an admin tier gets the screening details of a leave at any detachment');
reset role;

select * from finish();
rollback;
