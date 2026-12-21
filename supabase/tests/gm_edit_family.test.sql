-- #2900 PR 1 (migrations 20270122110000_gm_foundation_helpers.sql, 20270122110100_gm_edit_family.sql): the shared gate / helpers, the provenance tables and functions, and the edit family
-- (gm_edit_movement, gm_extend_borrowed_return, gm_delete_movement). Real session roles (`set local role` + request.jwt.claims). Run by `supabase test db`.
-- Each case names the production failure it catches. Synthetic fixtures only; everything rolls back.
begin;
create extension if not exists pgtap with schema extensions;
select no_plan();

-- ---- users: 1 super admin, 2 Deployment editor (not super), 3 read-only-Deployment admin, 4 ACTIVE supervisor with a leftover unrestricted classification, 5 INACTIVE admin
insert into auth.users (id, email, aud, role) select ('a2a2a2a2-0000-4000-8000-0000000000a' || n)::uuid, 'pgtap-gef' || n || '@pgtap.invalid', 'authenticated', 'authenticated' from generate_series(1, 5) n;
update public.profiles set roles = array['admin', 'super_admin'], status = 'active' where id = 'a2a2a2a2-0000-4000-8000-0000000000a1';
update public.profiles set roles = array['admin'], admin_classifications = array['deployment'], status = 'active' where id = 'a2a2a2a2-0000-4000-8000-0000000000a2';
update public.profiles set roles = array['admin'], admin_classifications = array['accounting'], status = 'active' where id = 'a2a2a2a2-0000-4000-8000-0000000000a3';
update public.profiles set roles = array['supervisor'], admin_classifications = array['deployment'], status = 'active' where id = 'a2a2a2a2-0000-4000-8000-0000000000a4';
update public.profiles set roles = array['admin'], admin_classifications = array['deployment'], status = 'inactive' where id = 'a2a2a2a2-0000-4000-8000-0000000000a5';
insert into public.admin_section_restrictions (classification, section_key, restricted_action) values
  ('accounting', 'deployment', 'write'), ('accounting', 'human-resources', 'write'), ('accounting', 'manhour', 'write');

insert into public.clients (id, name) values ('c2c2c2c2-0000-4000-8000-000000000001', 'pgTAP GEF Client');
insert into public.detachments (id, name, area, city, client_id, start_date) values
  ('d2d2d2d2-0000-4000-8000-000000000001', 'pgTAP GEF D1', 'NCR', 'Pgtap City', 'c2c2c2c2-0000-4000-8000-000000000001', '2025-01-01'),
  ('d2d2d2d2-0000-4000-8000-000000000002', 'pgTAP GEF D2', 'NCR', 'Pgtap City', 'c2c2c2c2-0000-4000-8000-000000000001', '2025-01-01');

create function pg_temp.g(n int) returns uuid language sql immutable as $f$ select ('e2e2e2e2-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid $f$;
create function pg_temp.m(n int) returns uuid language sql immutable as $f$ select ('b3b3b3b3-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid $f$;
create function pg_temp.d(n int) returns uuid language sql immutable as $f$ select ('d2d2d2d2-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid $f$;
create function pg_temp.uid(n int) returns uuid language sql immutable as $f$ select ('a2a2a2a2-0000-4000-8000-0000000000a' || n)::uuid $f$;
create function pg_temp.as_user(n int) returns void language sql as $f$ select set_config('request.jwt.claims', '{"sub":"a2a2a2a2-0000-4000-8000-0000000000a' || n || '","role":"authenticated"}', true) $f$;
-- run a statement that returns one value: its text, or 'SQLSTATE|message' (the failed statement's own writes roll back)
create function pg_temp.try(p_sql text) returns text language plpgsql as $f$
declare r text;
begin execute p_sql into r; return coalesce(r, 'null'); exception when others then return sqlstate || '|' || sqlerrm; end $f$;
create function pg_temp.ed(p_user int, p_mid uuid, p_patch jsonb) returns text language plpgsql as $f$
begin perform pg_temp.as_user(p_user); return pg_temp.try(format('select public.gm_edit_movement(%L, %L)::text', p_mid, p_patch)); end $f$;
create function pg_temp.ext(p_user int, p_mid uuid, p_new date) returns text language plpgsql as $f$
begin perform pg_temp.as_user(p_user); return pg_temp.try(format('select public.gm_extend_borrowed_return(%L, %L)', p_mid, p_new)); end $f$;
create function pg_temp.del(p_user int, p_mid uuid) returns text language plpgsql as $f$
begin perform pg_temp.as_user(p_user); return pg_temp.try(format('select public.gm_delete_movement(%L)::text', p_mid)); end $f$;
create function pg_temp.req(p_user int, p_right text, p_guard uuid default null, p_det uuid default null) returns text language plpgsql as $f$
begin perform pg_temp.as_user(p_user); return pg_temp.try(format('select public._gm_require(%L, %L, %L)::text', p_right, p_guard, p_det)); end $f$;
-- the whole row as text, to prove a refused call changed nothing
create function pg_temp.snap(p_mid uuid) returns text language sql as $f$ select to_jsonb(m)::text from public.guard_movement_reports m where m.id = p_mid $f$;
create temp table t_r(k text primary key, v text);
grant all on t_r to authenticated, anon;
create temp table t_s(k text primary key, v text);
grant all on t_s to authenticated;

insert into public.employees (id, employee_type, status, detachment_id) select pg_temp.g(n), 'guard', 'on_duty', pg_temp.d(1) from generate_series(1, 24) n;
insert into public.employees (id, employee_type, status, detachment_id, user_id) values (pg_temp.g(40), 'supervisor', 'on_duty', pg_temp.d(1), pg_temp.uid(4));
insert into public.detachment_supervisors (detachment_id, employee_id) values (pg_temp.d(1), pg_temp.g(40));

create function pg_temp.mv(n int, p_type text, p_review text, p_extra text default '') returns void language plpgsql as $f$
begin
  execute format($q$insert into public.guard_movement_reports (id, guard_id, detachment_id, movement_type, effective_date, review_status, submitted_by, applied_to_status, prior_status %s) values (%L, %L, %L, %L, '2026-12-01', %L, %L, true, 'on_duty' %s)$q$,
    case when p_extra = '' then '' else split_part(p_extra, '=>', 1) end, pg_temp.m(n), pg_temp.g(n), pg_temp.d(1), p_type, p_review, pg_temp.uid(1), case when p_extra = '' then '' else split_part(p_extra, '=>', 2) end);
end $f$;
select pg_temp.mv(1, 'on_sick_leave', 'acknowledged', ', notes=>, ''orig''');
select pg_temp.mv(2, 'on_duty_borrowed', 'borrowed', ', expected_return, borrowed_to_detachment_id=>, ''2026-12-10'', ' || quote_literal(pg_temp.d(2)));
select pg_temp.mv(3, 'on_duty_borrowed', 'borrowed', ', returned_at=>, now()');
select pg_temp.mv(4, 'on_duty_borrowed', 'borrowed');
select pg_temp.mv(5, 'awol_confirmed', 'cancelled', ', exit_sub_reason, notes=>, ''pay'', ''a''');
select pg_temp.mv(6, 'resigned', 'cancelled', ', exit_sub_reason=>, ''pay''');
select pg_temp.mv(7, 'assignment_order', 'deployed');
select pg_temp.mv(8, 'on_sick_leave', 'pending');
select pg_temp.mv(11, 'on_sick_leave', 'acknowledged', ', photo_urls=>, array[''p1.jpg'']');
select pg_temp.mv(12, 'on_sick_leave', 'acknowledged');
select pg_temp.mv(13, 'on_sick_leave', 'acknowledged');
select pg_temp.mv(14, 'on_sick_leave', 'acknowledged');
select pg_temp.mv(15, 'on_sick_leave', 'acknowledged');
select pg_temp.mv(17, 'on_sick_leave', 'acknowledged');
select pg_temp.mv(18, 'on_sick_leave', 'pending');
select pg_temp.mv(19, 'swap_day_off', 'pending', ', notes=>, ''request day off''');
select pg_temp.mv(20, 'on_sick_leave', 'borrowed');
select pg_temp.mv(21, 'resigned', 'cancelled');
-- episodes the exit sub-reason of the two void rows would propagate to (sync trigger, 20260812193000)
update public.employee_employment_episodes e set exit_movement_id = pg_temp.m(case when e.employee_id = pg_temp.g(5) then 5 else 6 end), exit_sub_reason = 'pay' where e.employee_id in (pg_temp.g(5), pg_temp.g(6));
-- import-return row (roster import filed it as a RETURN: a status flip is linked) and the resignation-sweep row (the run's log names it)
select pg_temp.mv(9, 'assignment_order', 'acknowledged', ', notes=>, ''Auto-filed by roster reseed pgtap''');
insert into public.roster_import_runs (started_at, run_day) values (now(), current_date);
create temp table t_aud as with a as (insert into public.employees_status_audit (employee_id) values (pg_temp.g(9)) returning id) select id from a;
insert into public.roster_import_movements (movement_id, run_day, created_at, import_effective_date, status_audit_id) select pg_temp.m(9), current_date, now(), current_date, id from t_aud;
select pg_temp.mv(10, 'resigned', 'pending', ', notes=>, ''Auto-filed: last working day passed - pgtap''');
set local session_replication_role = replica;
insert into public.resignation_overdue_movement_log (last_day, outcome, employee_id, document_record_id, filing_id, overdue_cycle, movement_id)
  values ('2026-12-01', 'filed', pg_temp.g(10), gen_random_uuid(), gen_random_uuid(), 1, pg_temp.m(10));
set local session_replication_role = origin;
-- a movement the request linked, one with an AWOL case pointing at it (a RESTRICT foreign key), one listed untrusted
insert into public.guard_requests (id, request_type, status, subject_guard_id, filing_supervisor_id, detachment_id, start_date, date_submitted, materialized_movement_id)
  values ('f2f2f2f2-0000-4000-8000-000000000001', 'transfer', 'approved', pg_temp.g(14), pg_temp.uid(4), pg_temp.d(1), '2026-12-01', '2026-11-30', pg_temp.m(14));
-- a second request that links no movement; an episode the cancelled resignation m(21) once closed (its exit sub-reason must stay empty)
insert into public.guard_requests (id, request_type, status, subject_guard_id, filing_supervisor_id, detachment_id, start_date, date_submitted)
  values ('f2f2f2f2-0000-4000-8000-000000000002', 'transfer', 'approved', pg_temp.g(14), pg_temp.uid(4), pg_temp.d(1), '2026-12-01', '2026-11-30');
update public.employee_employment_episodes e set exit_movement_id = pg_temp.m(21) where e.employee_id = pg_temp.g(21);
insert into public.awol_cases (employee_id, closing_movement_id) values (pg_temp.g(13), pg_temp.m(13));
insert into public.gm_untrusted_movements (movement_id, reason) values (pg_temp.m(12), 'pgtap'), (pg_temp.m(15), 'pgtap');
update public.gm_untrusted_movements set cleared_at = now(), cleared_by = pg_temp.uid(1), clear_note = 'checked' where movement_id = pg_temp.m(15);

create temp table t_ep as select exit_sub_reason as v from public.employee_employment_episodes where exit_movement_id = pg_temp.m(21);
insert into t_s values ('s1', pg_temp.snap(pg_temp.m(1))), ('s5', pg_temp.snap(pg_temp.m(5))), ('s6', pg_temp.snap(pg_temp.m(6))), ('s7', pg_temp.snap(pg_temp.m(7))), ('s9', pg_temp.snap(pg_temp.m(9))), ('s10', pg_temp.snap(pg_temp.m(10)));

-- ============================================================================================================
-- A. _gm_require / _gm_actor_role / _gm_today_pht: owner-only, and the gate (called as the owner with the caller's claims, as a DEFINER entry point would)
-- ============================================================================================================
-- catches: a helper callable by a session role would let any user probe or reuse the gate / spoof the actor role from the API
select is((select has_function_privilege('authenticated', 'public._gm_require(text, uuid, uuid)', 'EXECUTE') or has_function_privilege('anon', 'public._gm_require(text, uuid, uuid)', 'EXECUTE')), false, 'A1 _gm_require: no EXECUTE for authenticated or anon');
select is((select has_function_privilege('authenticated', 'public._gm_actor_role(uuid)', 'EXECUTE') or has_function_privilege('anon', 'public._gm_actor_role(uuid)', 'EXECUTE')), false, 'A2 _gm_actor_role: no EXECUTE for authenticated or anon');
select is((select has_function_privilege('authenticated', 'public._gm_today_pht()', 'EXECUTE') or has_function_privilege('anon', 'public._gm_today_pht()', 'EXECUTE')), false, 'A3 _gm_today_pht: no EXECUTE for authenticated or anon');
-- catches: a gate that only checks the classification (a supervisor with a leftover classification passes) or not the account status (an inactive admin keeps editing)
select is(pg_temp.req(2, 'deployment_edit'), '', 'A4 a Deployment editor passes deployment_edit');
select is(left(pg_temp.req(3, 'deployment_edit'), 5), '42501', 'A5 a read-only-Deployment admin is refused deployment_edit');
select is(left(pg_temp.req(4, 'deployment_edit'), 5), '42501', 'A6 an ACTIVE supervisor with an unrestricted classification is refused (the admin tier is inside)');
select is(left(pg_temp.req(5, 'deployment_edit'), 5), '42501', 'A7 an inactive admin is refused');
select set_config('request.jwt.claims', '{"role":"authenticated"}', true);
select is(left(pg_temp.try($$ select public._gm_require('deployment_edit')::text $$), 5), '42501', 'A8 claims with no sub are refused');
select is(pg_temp.req(2, 'section:human-resources'), '', 'A9 a section right follows can_edit_admin_section (an unrestricted classification passes)');
select is(left(pg_temp.req(3, 'section:manhour'), 5), '42501', 'A10 a section the classification is restricted on is refused');
select is(left(pg_temp.req(2, 'section:payroll'), 5), '22023', 'A11 an unknown section key is a programming error (22023), not a pass');
select is(left(pg_temp.req(1, 'bogus'), 5), '22023', 'A12 an unknown right is 22023, even for a super admin');
select is(pg_temp.req(1, 'super_admin'), '', 'A13 a super admin passes super_admin');
select is(left(pg_temp.req(2, 'super_admin'), 5), '42501', 'A14 a Deployment editor who is not a super admin is refused super_admin');
select is(pg_temp.req(4, 'supervisor_file', pg_temp.g(1), pg_temp.d(1)), '', 'A15 a supervisor of the detachment may file for its guard (the admin tier is NOT required for supervisor_file)');
select is(left(pg_temp.req(4, 'supervisor_file', pg_temp.g(1), pg_temp.d(2)), 5), '42501', 'A16 a supervisor of another detachment is refused');
select is(left(pg_temp.req(2, 'supervisor_file', pg_temp.g(1), pg_temp.d(1)), 5), '42501', 'A17 an admin who is not a supervisor of the detachment is refused supervisor_file');
-- catches: an actor role that calls any no-user session "cron" (the audit would credit the system for a person's action) or calls a stranger "supervisor"
select set_config('request.jwt.claims', null, true);
select is(public._gm_actor_role(), 'cron', 'A18 no claims, owner session: the system actor is cron');
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select is(public._gm_actor_role(), 'cron', 'A19 service_role claims without a user: cron');
select set_config('request.jwt.claims', '{"role":"authenticated"}', true);
select is(public._gm_actor_role(), 'admin', 'A20 an authenticated session with no user is NOT cron');
select pg_temp.as_user(4);
select is(public._gm_actor_role('f2f2f2f2-0000-4000-8000-000000000001'), 'supervisor', 'A21 the request''s own filing supervisor is supervisor');
select pg_temp.as_user(2);
select is(public._gm_actor_role('f2f2f2f2-0000-4000-8000-000000000001'), 'admin', 'A22 another user acting on the same request is admin');
-- catches: a PHT date taken from the session time zone (wrong day for a few hours a day); three zones cover every hour of the day
select set_config('timezone', 'UTC', true);
select is(public._gm_today_pht(), (now() at time zone 'Asia/Manila')::date, 'A23 _gm_today_pht is the Manila date under UTC');
select set_config('timezone', 'Pacific/Kiritimati', true);
select is(public._gm_today_pht(), (now() at time zone 'Asia/Manila')::date, 'A24 ... under Pacific/Kiritimati');
select set_config('timezone', 'Pacific/Pago_Pago', true);
select is(public._gm_today_pht(), (now() at time zone 'Asia/Manila')::date, 'A25 ... under Pacific/Pago_Pago');
select set_config('timezone', 'UTC', true);

-- ============================================================================================================
-- B. provenance tables and the two super-admin functions
-- ============================================================================================================
-- the version (rev) of the held movement a super admin reviewed (read as the owner; a custom setting, so a session role can use it)
select set_config('gm.v12', (select rev::text from public.guard_movement_reports where id = pg_temp.m(12)), true);
set local role authenticated;
select pg_temp.as_user(1);
insert into t_r values ('b_ins', pg_temp.try($$ insert into public.gm_untrusted_movements (movement_id, reason) values (gen_random_uuid(), 'x') returning 1 $$));
insert into t_r values ('b_upd', pg_temp.try($$ update public.gm_untrusted_movements set reason = 'y' returning 1 $$));
insert into t_r values ('b_del', pg_temp.try($$ delete from public.gm_untrusted_movements returning 1 $$));
insert into t_r values ('b_ins2', pg_temp.try($$ insert into public.gm_link_adjudications (request_id, movement_id, adjudicated_by, note) values (gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), 'x') returning 1 $$));
insert into t_r values ('b_del2', pg_temp.try($$ delete from public.gm_link_adjudications returning 1 $$));
insert into t_r values ('b_sa_read', pg_temp.try($$ select count(*)::text from public.gm_untrusted_movements $$));
select pg_temp.as_user(2);
insert into t_r values ('b_ed_read', pg_temp.try($$ select count(*)::text from public.gm_untrusted_movements $$));
insert into t_r values ('b_clear_ed', pg_temp.try(format('select public.gm_clear_untrusted_movement(%L, %L, %L, ''{"ip":"198.51.100.7","user_agent":"pgtap-agent"}''::jsonb)::text', pg_temp.m(12), 'note', current_setting('gm.v12'))));
insert into t_r values ('b_adj_ed', pg_temp.try(format('select public.gm_adjudicate_request_link(%L, %L, %L)::text', 'f2f2f2f2-0000-4000-8000-000000000001'::uuid, pg_temp.m(14), 'note')));
select pg_temp.as_user(1);
insert into t_r values ('b_clear_blank', pg_temp.try(format('select public.gm_clear_untrusted_movement(%L, %L, %L, ''{"ip":"198.51.100.7","user_agent":"pgtap-agent"}''::jsonb)::text', pg_temp.m(12), '   ', current_setting('gm.v12'))));
insert into t_r values ('b_adj_blank', pg_temp.try(format('select public.gm_adjudicate_request_link(%L, %L, %L)::text', 'f2f2f2f2-0000-4000-8000-000000000001'::uuid, pg_temp.m(14), '')));
insert into t_r values ('b_clear_ws', pg_temp.try(format('select public.gm_clear_untrusted_movement(%L, %L, %L, ''{"ip":"198.51.100.7","user_agent":"pgtap-agent"}''::jsonb)::text', pg_temp.m(12), E' \t\n ', current_setting('gm.v12'))));
insert into t_r values ('b_adj_ws', pg_temp.try(format('select public.gm_adjudicate_request_link(%L, %L, %L)::text', 'f2f2f2f2-0000-4000-8000-000000000001'::uuid, pg_temp.m(14), E'\n\t')));
insert into t_r values ('b_clear_null', pg_temp.try(format('select public.gm_clear_untrusted_movement(%L, %L, null, ''{"ip":"198.51.100.7","user_agent":"pgtap-agent"}''::jsonb)::text', pg_temp.m(12), 'note')));
insert into t_r values ('b_clear_stale', pg_temp.try(format('select public.gm_clear_untrusted_movement(%L, %L, %L::bigint, ''{"ip":"198.51.100.7","user_agent":"pgtap-agent"}''::jsonb)::text', pg_temp.m(12), 'note', (current_setting('gm.v12')::bigint - 1))));
insert into t_r values ('b_clear_gone', pg_temp.try(format('select public.gm_clear_untrusted_movement(%L, %L, %L, ''{"ip":"198.51.100.7","user_agent":"pgtap-agent"}''::jsonb)::text', gen_random_uuid(), 'note', current_setting('gm.v12'))));
insert into t_r values ('open_after_stale', (select count(*)::text from public.gm_untrusted_movements where movement_id = pg_temp.m(12) and cleared_at is null));
insert into t_r values ('b_clear', pg_temp.try(format('select public.gm_clear_untrusted_movement(%L, %L, %L, ''{"ip":"198.51.100.7","user_agent":"pgtap-agent"}''::jsonb)::text', pg_temp.m(12), E'\t  checked on paper \n', current_setting('gm.v12'))));
insert into t_r values ('b_clear_again', pg_temp.try(format('select public.gm_clear_untrusted_movement(%L, %L, %L, ''{"ip":"198.51.100.7","user_agent":"pgtap-agent"}''::jsonb)::text', pg_temp.m(12), 'again', current_setting('gm.v12'))));
insert into t_r values ('b_adj', pg_temp.try(format('select public.gm_adjudicate_request_link(%L, %L, %L)::text', 'f2f2f2f2-0000-4000-8000-000000000001'::uuid, pg_temp.m(14), E'\nlink checked\t')));
insert into t_r values ('b_adj_again', pg_temp.try(format('select public.gm_adjudicate_request_link(%L, %L, %L)::text', 'f2f2f2f2-0000-4000-8000-000000000001'::uuid, pg_temp.m(14), 'again')));
insert into t_r values ('b_adj_nf', pg_temp.try(format('select public.gm_adjudicate_request_link(%L, %L, %L)::text', gen_random_uuid(), pg_temp.m(14), 'x')));
insert into t_r values ('b_adj_other', pg_temp.try(format('select public.gm_adjudicate_request_link(%L, %L, %L)::text', 'f2f2f2f2-0000-4000-8000-000000000001'::uuid, pg_temp.m(1), 'wrong movement')));
insert into t_r values ('b_adj_nolink', pg_temp.try(format('select public.gm_adjudicate_request_link(%L, %L, %L)::text', 'f2f2f2f2-0000-4000-8000-000000000002'::uuid, pg_temp.m(14), 'no link')));
set local role anon;
insert into t_r values ('b_anon_read', pg_temp.try($$ select count(*)::text from public.gm_untrusted_movements $$));
reset role;
-- catches: a session write to the provenance tables would let a user clear their own flag or forge an adjudication
select is((select v from t_r where k = 'b_ins'), '42501|permission denied for table gm_untrusted_movements', 'B1 not even a super admin session can INSERT into gm_untrusted_movements');
select is((select left(v, 5) from t_r where k = 'b_upd'), '42501', 'B2 ... UPDATE');
select is((select left(v, 5) from t_r where k = 'b_del'), '42501', 'B3 ... DELETE');
select is((select left(v, 5) from t_r where k = 'b_ins2'), '42501', 'B4 ... INSERT into gm_link_adjudications');
select is((select left(v, 5) from t_r where k = 'b_del2'), '42501', 'B5 ... DELETE from gm_link_adjudications');
select is((select left(v, 5) from t_r where k = 'b_anon_read'), '42501', 'B6 anon cannot read the provenance tables');
-- catches: the policy admitting every admin (the untrusted list would show Deployment editors which movements are held)
select is((select v from t_r where k = 'b_sa_read'), '2', 'B7 a super admin reads the untrusted list (two rows) ... ');
select is((select v from t_r where k = 'b_ed_read'), '0', 'B8 ... a Deployment editor who is not a super admin reads none');
select is((select left(v, 5) from t_r where k = 'b_clear_ed'), '42501', 'B9 gm_clear_untrusted_movement: a non-super-admin is refused');
select is((select left(v, 5) from t_r where k = 'b_adj_ed'), '42501', 'B10 gm_adjudicate_request_link: a non-super-admin is refused');
select is((select left(v, 5) from t_r where k = 'b_clear_blank'), '22023', 'B11 a blank clear note is refused (the audit needs a reason)');
select is((select left(v, 5) from t_r where k = 'b_adj_blank'), '22023', 'B12 a blank adjudication note is refused');
select is((select v from t_r where k = 'b_clear'), '{"status": "cleared"}', 'B13 a super admin clears a listed movement');
select is((select cleared_by::text || '|' || clear_note from public.gm_untrusted_movements where movement_id = pg_temp.m(12)), pg_temp.uid(1)::text || '|checked on paper', 'B14 the clear is stamped with the caller and the trimmed note');
select is((select v from t_r where k = 'b_clear_again'), '{"status": "not_listed"}', 'B15 clearing twice does not restamp (not_listed)');
select is((select v from t_r where k = 'b_adj'), '{"status": "adjudicated"}', 'B16 a super admin adjudicates a link');
select is((select adjudicated_by::text || '|' || note from public.gm_link_adjudications where request_id = 'f2f2f2f2-0000-4000-8000-000000000001' and movement_id = pg_temp.m(14)), pg_temp.uid(1)::text || '|link checked', 'B17 the adjudication is stamped with the caller');
select is((select v from t_r where k = 'b_adj_again'), '{"status": "already_adjudicated"}', 'B18 a second adjudication of the same pair keeps the first (no overwrite)');
select is((select v from t_r where k = 'b_adj_nf'), '{"status": "not_found"}', 'B19 an unknown request is not_found (the table has no foreign key to catch it)');
-- catches (R1-B8): a tab- or newline-only note recorded as a completed decision with no readable reason (btrim strips spaces only)
select is((select left(v, 5) from t_r where k = 'b_clear_ws') || '|' || (select left(v, 5) from t_r where k = 'b_adj_ws'), '22023|22023', 'B20 a tab / newline-only note is refused by both functions (B14 / B17 also prove the stored note is trimmed of tabs and newlines)');
-- catches (R1-B3): an adjudication of a pair the request does not hold (a stale or mistyped movement would later vouch for a restore of the wrong link)
select is((select v from t_r where k = 'b_adj_other') || '|' || (select v from t_r where k = 'b_adj_nolink'), '{"status": "not_linked"}|{"status": "not_linked"}', 'B21 a request that links another movement, or none, is not_linked');
select is((select count(*)::int from public.gm_link_adjudications where movement_id in (pg_temp.m(1)) or request_id = 'f2f2f2f2-0000-4000-8000-000000000002'), 0, 'B22 ... and nothing was written for either');
-- catches (#244 R2-B1): the version checked in a separate request from the clear, so an edit landing in between was released unchecked
select is((select left(v, 5) from t_r where k = 'b_clear_null'), '22023', 'B23 a clear without the reviewed version is refused');
select is((select v from t_r where k = 'b_clear_stale') || '|' || (select v from t_r where k = 'b_clear_gone'), '{"status": "changed"}|{"status": "changed"}', 'B24 a stale version, or a movement that is gone, answers changed');
select is((select v from t_r where k = 'open_after_stale'), '1', 'B25 ... and the stale attempt left the hold open (cleared nothing)');

-- ============================================================================================================
-- C. gm_edit_movement
-- ============================================================================================================
select pg_temp.mv(16, 'on_sick_leave', 'acknowledged', ', notes=>, ''forbidden-target''');
insert into t_s values ('s16', pg_temp.snap(pg_temp.m(16)));
-- R6-F1: an ACKNOWLEDGED assignment order (guard 22) that a completed back-to-duty request points at (the 20270121150000 guard fixture shape; the privileged insert is the system)
select pg_temp.mv(22, 'assignment_order', 'acknowledged', ', notes=>, ''linked-order''');
insert into public.guard_movement_reports (id, guard_id, detachment_id, movement_type, effective_date, review_status, submitted_by, resulting_movement_id)
  values (pg_temp.m(23), pg_temp.g(22), pg_temp.d(1), 'request_back_to_duty', '2026-11-25', 'back_to_duty', pg_temp.uid(1), pg_temp.m(22));
set local role authenticated;
insert into t_r select 'fk_' || k, pg_temp.ed(2, pg_temp.m(16), jsonb_build_object(k, 'x')) from unnest(array['review_status', 'applied_to_status', 'guard_id', 'returned_by', 'applied_seq', 'edited_by', 'updated_at', 'submitted_by', 'reviewer_id']) k;
insert into t_r values ('notobj', pg_temp.ed(2, pg_temp.m(16), '[1]'::jsonb));
insert into t_r values ('ro', pg_temp.ed(3, pg_temp.m(16), '{"notes":"ro"}'));
insert into t_r values ('sup', pg_temp.ed(4, pg_temp.m(16), '{"notes":"sup"}'));
insert into t_r values ('inactive', pg_temp.ed(5, pg_temp.m(16), '{"notes":"inactive"}'));
select set_config('request.jwt.claims', '{"role":"authenticated"}', true);
insert into t_r values ('nosub', pg_temp.try(format('select public.gm_edit_movement(%L, %L)::text', pg_temp.m(16), '{"notes":"nosub"}'::jsonb)));
insert into t_r values ('nf', pg_temp.ed(2, gen_random_uuid(), '{"notes":"x"}'));
insert into t_r values ('pair_ack', pg_temp.ed(2, pg_temp.m(1), '{"movement_type":"on_duty_borrowed"}'));
insert into t_r values ('pair_dep', pg_temp.ed(2, pg_temp.m(7), '{"movement_type":"on_sick_leave"}'));
insert into t_r values ('link_retype', pg_temp.ed(2, pg_temp.m(22), '{"movement_type":"on_sick_leave"}'));
insert into t_r values ('link_notes', pg_temp.ed(2, pg_temp.m(22), '{"notes":"linked-order edited"}'));
insert into t_r values ('pair_ok',pg_temp.ed(2, pg_temp.m(8), '{"movement_type":"on_duty_borrowed"}'));
insert into t_r values ('void_awol', pg_temp.ed(2, pg_temp.m(5), '{"notes":"n2","exit_sub_reason":"health"}'));
insert into t_r values ('void_res', pg_temp.ed(2, pg_temp.m(6), '{"exit_sub_reason":"health"}'));
insert into t_r values ('void_same', pg_temp.ed(2, pg_temp.m(6), '{"exit_sub_reason":"pay","desirable":null,"notes":"kept"}'));
insert into t_r values ('swap_to', pg_temp.ed(2, pg_temp.m(18), '{"movement_type":"swap_day_off"}'));
insert into t_r values ('consec_to', pg_temp.ed(2, pg_temp.m(18), '{"movement_type":"consecutive_day_off"}'));
insert into t_r values ('swap_notes', pg_temp.ed(2, pg_temp.m(19), '{"notes":"still editable"}'));
insert into t_r values ('rt_void1', pg_temp.ed(2, pg_temp.m(21), '{"movement_type":"on_sick_leave"}'));
insert into t_r values ('rt_void2', pg_temp.ed(2, pg_temp.m(21), '{"movement_type":"resigned","exit_sub_reason":"health"}'));
insert into t_r values ('notes_ok', pg_temp.ed(2, pg_temp.m(1), '{"notes":"edited"}'));
insert into t_r values ('pht', pg_temp.ed(2, pg_temp.m(1), '{"scr_texted_at":"2026-12-07T23:30:00+08:00","effective_date":"2026-12-07"}'));
insert into t_r values ('imp_date', pg_temp.ed(2, pg_temp.m(9), '{"effective_date":"2026-12-02"}'));
insert into t_r values ('imp_det', pg_temp.ed(2, pg_temp.m(9), jsonb_build_object('detachment_id', pg_temp.d(2))));
insert into t_r values ('sweep_ok', pg_temp.ed(2, pg_temp.m(10), '{"reviewer_notes":"seen"}'));
insert into t_r values ('sweep_id', pg_temp.ed(2, pg_temp.m(10), '{"movement_type":"dismissed"}'));
reset role;
-- catches: an allowlist that is a blocklist (the next column added would be editable), or a forbidden key silently ignored
select is((select count(*)::int from t_r where k like 'fk\_%' and v = '22023|forbidden_key: ' || substr(k, 4)), 9, 'C1 each of review_status, applied_to_status, guard_id, returned_by, applied_seq, edited_by, updated_at, submitted_by, reviewer_id is refused forbidden_key (22023)');
select is(pg_temp.snap(pg_temp.m(16)), (select v from t_s where k = 's16'), 'C2 every refused call (forbidden keys, read-only, supervisor, inactive, no user) left the row exactly as it was');
select is((select left(v, 5) from t_r where k = 'notobj'), '22023', 'C3 a patch that is not a JSON object is refused');
-- catches: the DEFINER function widening who may edit
select is((select left(v, 5) from t_r where k = 'ro'), '42501', 'C4 a read-only-Deployment admin is refused');
select is((select left(v, 5) from t_r where k = 'sup'), '42501', 'C5 an ACTIVE supervisor with an unrestricted admin classification is refused (tier check)');
select is((select left(v, 5) from t_r where k = 'inactive'), '42501', 'C6 an inactive user is refused');
select is((select left(v, 5) from t_r where k = 'nosub'), '42501', 'C7 claims with no sub are refused');
select is((select v from t_r where k = 'nf'), 'P0002|not_found', 'C8 an unknown movement is P0002 not_found');
-- catches: an edit that retypes a row into a state its type can never be in (an acknowledged loan outside the Borrowed queue; a deployed order relabelled as leave)
select is((select v from t_r where k = 'pair_ack'), '22023|type_pair', 'C9 an acknowledged report cannot be retyped to on_duty_borrowed');
select is((select v from t_r where k = 'pair_dep'), '22023|type_pair', 'C10 a deployed assignment order cannot be retyped to on_sick_leave');
select is((select v::jsonb ->> 'status' from t_r where k = 'pair_ok'), 'updated', 'C11 a pending report can still be retyped to on_duty_borrowed (a valid pair)');
-- catches (R6-F1): the DEFINER function counting as "the system" for the table trigger, so an editor retypes an acknowledged order a completed back-to-duty request points at (the request then points at a row neither rbtd guard covers)
select is((select left(v, 5) || '|' || (v like '%type_pair%')::text from t_r where k = 'link_retype'), '22023|true', 'C11a a linked acknowledged assignment order cannot be retyped through gm_edit_movement (22023 type_pair)');
select is((select movement_type from public.guard_movement_reports where id = pg_temp.m(22)), 'assignment_order', 'C11b ... and the linked order keeps its type');
-- catches (R6-F1): the new check refusing every edit of a linked order, not only its type
select is((select v::jsonb ->> 'status' from t_r where k = 'link_notes') || '|' || (select notes from public.guard_movement_reports where id = pg_temp.m(22)), 'updated|linked-order edited', 'C11c a non-type edit of the linked order still saves');
-- catches (G3): the exit reason of a void row rewriting the episode it once closed
select is((select v::jsonb -> 'dropped' from t_r where k = 'void_awol'), '["exit_sub_reason"]'::jsonb, 'C12 void awol_confirmed: the exit_sub_reason key is dropped and the reply lists it');
select is((select notes || '|' || exit_sub_reason from public.guard_movement_reports where id = pg_temp.m(5)), 'n2|pay', 'C13 ... notes are saved, the stored sub-reason is unchanged');
select is((select exit_sub_reason from public.employee_employment_episodes where exit_movement_id = pg_temp.m(5)), 'pay', 'C14 ... and the episode keeps its sub-reason');
select is((select v from t_r where k = 'void_res'), '22023|void_row', 'C15 void resigned: changing the exit sub-reason is refused (void_row)');
select is((select exit_sub_reason from public.employee_employment_episodes where exit_movement_id = pg_temp.m(6)), 'pay', 'C16 ... and the episode is unchanged');
-- catches: refusing the report form's re-sent unchanged values (an edit outage on every void row)
select is((select v::jsonb ->> 'status' from t_r where k = 'void_same'), 'updated', 'C17 void resigned: re-sending the UNCHANGED sub-reason and a null desirable passes');
select is((select notes from public.guard_movement_reports where id = pg_temp.m(6)), 'kept', 'C18 ... and the note is saved');
-- catches (R1-B1): a void row retyped out of an exit type and back with an exit_sub_reason, rewriting the episode it once closed through the sync trigger
select is((select v::jsonb ->> 'status' from t_r where k = 'rt_void1') || '|' || (select v from t_r where k = 'rt_void2'), 'updated|22023|void_row', 'C27 cancelled resigned: retype to sick leave passes, retyping back WITH an exit_sub_reason is refused (void_row)');
select is((select exit_sub_reason from public.employee_employment_episodes where exit_movement_id = pg_temp.m(21)) is not distinct from (select v from t_ep), true, 'C28 ... and the linked episode keeps its (empty) exit sub-reason');
-- catches (R1-B5): a report retyped to a day-off type only a request creates (it would mint day-off provenance with no request)
select is((select v from t_r where k = 'swap_to') || '|' || (select v from t_r where k = 'consec_to'), '22023|type_not_editable|22023|type_not_editable', 'C29 a pending report cannot be retyped to swap_day_off or consecutive_day_off');
select is((select movement_type from public.guard_movement_reports where id = pg_temp.m(18)), 'on_sick_leave', 'C30 ... and its type is unchanged');
select is((select v::jsonb ->> 'status' from t_r where k = 'swap_notes'), 'updated', 'C31 a row that already has such a type stays editable for other columns');
select is((select v::jsonb -> 'changed' from t_r where k = 'notes_ok'), '["notes"]'::jsonb, 'C19 the reply names the changed columns');
select is((select edited_by from public.guard_movement_reports where id = pg_temp.m(1)), pg_temp.uid(2), 'C20 an edit stamps edited_by = the caller');
-- catches: a timestamp stored 8 hours off (an unlabelled local time read as UTC)
select is((select scr_texted_at::timestamptz from public.guard_movement_reports where id = pg_temp.m(1)), '2026-12-07T15:30:00+00'::timestamptz, 'C21 PHT round trip: local 2026-12-07T23:30 (+08:00) is stored as the same instant');
-- catches: an RPC that re-implements (and so regresses) the protected-row rules
select is((select v::jsonb ->> 'status' from t_r where k = 'imp_date'), 'updated', 'C22 import-return row: a date correction by an editor is allowed');
select is((select left(v, 5) from t_r where k = 'imp_det'), '42501', 'C23 import-return row: a detachment change is refused by the trigger');
select is((select v::jsonb ->> 'status' from t_r where k = 'sweep_ok'), 'updated', 'C24 resignation-sweep row: an ordinary edit by the authorised actor passes');
select is((select left(v, 5) from t_r where k = 'sweep_id'), '42501', 'C25 resignation-sweep row: an identity change (type) is refused by the trigger');
select is((select movement_type from public.guard_movement_reports where id = pg_temp.m(10)), 'resigned', 'C26 ... and the type is unchanged');

-- ============================================================================================================
-- D. gm_extend_borrowed_return
-- ============================================================================================================
set local role authenticated;
insert into t_r values ('x_returned', pg_temp.ext(2, pg_temp.m(3), '2026-12-20'));
insert into t_r values ('x_equal', pg_temp.ext(2, pg_temp.m(2), '2026-12-10'));
insert into t_r values ('x_earlier', pg_temp.ext(2, pg_temp.m(2), '2026-12-09'));
insert into t_r values ('x_sup', pg_temp.ext(4, pg_temp.m(2), '2026-12-20'));
insert into t_r values ('x_ro', pg_temp.ext(3, pg_temp.m(2), '2026-12-20'));
insert into t_r values ('x_nf', pg_temp.ext(2, gen_random_uuid(), '2026-12-20'));
insert into t_r values ('x_ok', pg_temp.ext(2, pg_temp.m(2), '2026-12-11'));
insert into t_r values ('x_null', pg_temp.ext(2, pg_temp.m(4), '2026-12-15'));
insert into t_r values ('x_notloan', pg_temp.ext(2, pg_temp.m(20), '2026-12-15'));
reset role;
-- catches (G10): a returned loan "extended" and audited as if it were still out
select is((select v from t_r where k = 'x_returned'), 'not_active', 'D1 a returned loan is not_active');
select is((select v from t_r where k = 'x_equal') || '|' || (select v from t_r where k = 'x_earlier'), 'not_later|not_later', 'D2 an equal or earlier date is not_later');
select is((select left(v, 5) from t_r where k = 'x_sup'), '42501', 'D3 a supervisor is refused');
select is((select left(v, 5) from t_r where k = 'x_ro'), '42501', 'D4 a read-only-Deployment admin is refused');
select is((select v from t_r where k = 'x_nf'), 'not_found', 'D5 an unknown movement is not_found');
select is((select v from t_r where k = 'x_ok') || '|' || (select expected_return::text || '|' || edited_by::text from public.guard_movement_reports where id = pg_temp.m(2)), 'extended|2026-12-11|' || pg_temp.uid(2)::text, 'D6 a later date extends and stamps the caller');
-- catches (R1-B6): a sick-leave row carrying review_status borrowed "extended" as if it were a loan
select is((select v from t_r where k = 'x_notloan') || '|' || (select coalesce(expected_return::text, 'null') from public.guard_movement_reports where id = pg_temp.m(20)), 'not_active|null', 'D8 a borrowed-status row that is not an on_duty_borrowed loan is not_active and unchanged');
-- catches: refusing every loan filed without a return date
select is((select v from t_r where k = 'x_null') || '|' || (select expected_return::text from public.guard_movement_reports where id = pg_temp.m(4)), 'extended|2026-12-15', 'D7 a loan with no current return date accepts any date');

-- ============================================================================================================
-- E. gm_delete_movement
-- ============================================================================================================
insert into public.gm_untrusted_movements (movement_id, reason) values (pg_temp.m(17), 'pgtap-held');
set local role authenticated;
select pg_temp.as_user(2);
insert into t_r values ('d_direct', pg_temp.try(format('delete from public.guard_movement_reports where id = %L returning id::text', pg_temp.m(17))));
insert into t_r values ('k_held', pg_temp.try(format('update public.guard_movement_reports set id = gen_random_uuid() where id = %L returning id::text', pg_temp.m(17))));
insert into t_r values ('k_cleared', pg_temp.try(format('update public.guard_movement_reports set id = gen_random_uuid() where id = %L returning id::text', pg_temp.m(15))));
insert into t_r values ('k_adj', pg_temp.try(format('update public.guard_movement_reports set id = gen_random_uuid() where id = %L returning id::text', pg_temp.m(14))));
insert into t_r values ('k_free', pg_temp.try(format('update public.guard_movement_reports set id = gen_random_uuid() where id = %L returning id::text', pg_temp.m(19))));
reset role;
insert into t_r values ('k_free_cnt', (select count(*)::text from public.guard_movement_reports where id = pg_temp.m(19)));
-- #2900 PR 8: the same direct statements as the OWNER (what the row guards still stand between: a service_role / owner-path write); the session role's own attempts above are now refused by the missing table privilege
insert into t_r values ('od_direct', pg_temp.try(format('delete from public.guard_movement_reports where id = %L returning id::text', pg_temp.m(17))));
insert into t_r values ('ok_held', pg_temp.try(format('update public.guard_movement_reports set id = gen_random_uuid() where id = %L returning id::text', pg_temp.m(17))));
insert into t_r values ('ok_cleared', pg_temp.try(format('update public.guard_movement_reports set id = gen_random_uuid() where id = %L returning id::text', pg_temp.m(15))));
insert into t_r values ('ok_adj', pg_temp.try(format('update public.guard_movement_reports set id = gen_random_uuid() where id = %L returning id::text', pg_temp.m(14))));
insert into t_r values ('ok_free', pg_temp.try(format('update public.guard_movement_reports set id = gen_random_uuid() where id = %L returning id::text', pg_temp.m(19))));
set local role authenticated;
select pg_temp.as_user(2);
insert into t_r values ('d_ed', pg_temp.del(2, pg_temp.m(11)));
insert into t_r values ('d_held', pg_temp.del(1, pg_temp.m(17)));
insert into t_r values ('d_ref', pg_temp.del(1, pg_temp.m(13)));
insert into t_r values ('d_ok', pg_temp.del(1, pg_temp.m(11)));
insert into t_r values ('d_gone', pg_temp.del(1, pg_temp.m(11)));
insert into t_r values ('d_linked', pg_temp.del(1, pg_temp.m(14)));
insert into t_r values ('d_cleared', pg_temp.del(1, pg_temp.m(12)));
reset role;
-- catches: a Deployment editor (not a super admin) deleting records, which only the app gate enforced
select is((select left(v, 5) from t_r where k = 'd_ed'), '42501', 'E1 a Deployment editor who is not a super admin is refused');
select is((select count(*)::int from public.guard_movement_reports where id = pg_temp.m(11)), 0, 'E2 ... and a super admin''s delete of the same row works afterwards (it was kept by the refusal)');
select is((select v from t_r where k = 'd_ok'), '{"status": "deleted", "photo_urls": ["p1.jpg"]}', 'E3 a super admin deletes a movement and gets its photo_urls back');
select is((select v from t_r where k = 'd_gone'), '{"status": "not_found"}', 'E4 deleting it again is not_found');
-- catches: a movement of unverified provenance deleted before a super admin has checked it
select is((select v from t_r where k = 'd_held') || '|' || (select count(*)::text from public.guard_movement_reports where id = pg_temp.m(17)), '{"status": "provenance_unverified"}|1', 'E5 a listed, uncleared movement is refused provenance_unverified and the row is kept');
select is((select v from t_r where k = 'd_cleared'), '{"status": "deleted", "photo_urls": []}', 'E6 a movement whose flag a super admin cleared (B13) is deletable');
-- catches (R1-B2): a Deployment editor's direct table DELETE erasing a movement whose provenance is unverified, and its hold with it (PR 8: refused for the session by the missing privilege; the row guard still refuses the owner path)
select is((select v from t_r where k = 'd_direct') || '|' || (select count(*)::text from public.guard_movement_reports where id = pg_temp.m(17)) || '|' || (select count(*)::text from public.gm_untrusted_movements where movement_id = pg_temp.m(17)),
  '42501|permission denied for table guard_movement_reports|1|1', 'E9 a session''s direct DELETE of a held movement is refused (42501, PR 8: no DELETE privilege); the movement and its hold are kept');
select is((select v from t_r where k = 'od_direct') || '|' || (select count(*)::text from public.guard_movement_reports where id = pg_temp.m(17)) || '|' || (select count(*)::text from public.gm_untrusted_movements where movement_id = pg_temp.m(17)),
  '42501|provenance_unverified|1|1', 'E9b the same DELETE as the owner is still refused by the row guard (42501 provenance_unverified); the movement and its hold are kept');
-- catches (R2-B1): a held movement's id changed by a direct UPDATE (the foreign key that once refused it is gone), leaving the hold under the old id so the renamed movement could then be deleted
select is((select v from t_r where k = 'k_held') || '|' || (select count(*)::text from public.guard_movement_reports where id = pg_temp.m(17)), '42501|permission denied for table guard_movement_reports|1', 'E12 a session''s direct id change of a held movement is refused (42501, PR 8: no UPDATE privilege); the row keeps its id');
select is((select v from t_r where k = 'k_cleared') || '|' || (select v from t_r where k = 'k_adj') || '|' || (select count(*)::text from public.guard_movement_reports where id = pg_temp.m(15)),
  '42501|permission denied for table guard_movement_reports|42501|permission denied for table guard_movement_reports|1', 'E13 nor can a session change the id of a movement whose hold was cleared or that a link adjudication names (42501, PR 8)');
select is((select v from t_r where k = 'k_free') || '|' || (select v from t_r where k = 'k_free_cnt'), '42501|permission denied for table guard_movement_reports|1', 'E14 PR 8: even a movement no hold or adjudication names cannot change its id from a session (42501); the row keeps its id');
-- the row guards behind the privilege (R2-B1), as the owner
select is((select v from t_r where k = 'ok_held') || '|' || (select count(*)::text from public.guard_movement_reports where id = pg_temp.m(17)), '42501|provenance_referenced|1', 'E12b as the owner a held movement''s id still cannot be changed (42501 provenance_referenced); the row keeps its id');
select is((select v from t_r where k = 'ok_cleared') || '|' || (select v from t_r where k = 'ok_adj') || '|' || (select count(*)::text from public.guard_movement_reports where id = pg_temp.m(15)),
  '42501|provenance_referenced|42501|provenance_referenced|1', 'E13b nor, as the owner, can the id of a movement whose hold was cleared or that a link adjudication names (their records would be orphaned)');
-- allow side: the guard must not refuse an ordinary re-key of an unreferenced movement
select is((select v ~ '^[0-9a-f-]{36}$' from t_r where k = 'ok_free'), true, 'E14b as the owner a movement no hold or adjudication names can still change its id');
-- catches (R2-B2): a hold listed for a movement that does not exist (no foreign key to refuse it), or racing the movement's delete
select is(pg_temp.try($$ insert into public.gm_untrusted_movements (movement_id, reason) values (gen_random_uuid(), 'pgtap-missing') returning 1 $$), '23503|movement_not_found', 'E15 a hold for a movement id that does not exist is refused');
-- catches (R1-F2 / #3200): the provenance record cascading away with the movement it describes
select is((select cleared_by::text || '|' || clear_note from public.gm_untrusted_movements where movement_id = pg_temp.m(12)), pg_temp.uid(1)::text || '|checked on paper', 'E10 after the cleared movement is deleted (E6) its hold row, with who cleared it and the note, is still there');
select is((select count(*)::int from public.gm_link_adjudications where movement_id = pg_temp.m(14)), 1, 'E11 and the adjudication of the deleted, request-linked movement (B16) is still there');
-- catches: a foreign-key error reaching the user as a raw database message instead of "referenced"
select is((select v from t_r where k = 'd_ref') || '|' || (select count(*)::text from public.guard_movement_reports where id = pg_temp.m(13)), '{"status": "referenced"}|1', 'E7 a movement an AWOL case points at is referenced, and kept');
-- catches: the delete leaving the request pointing at a deleted movement
select is((select v from t_r where k = 'd_linked') || '|' || (select coalesce(materialized_movement_id::text, 'null') from public.guard_requests where id = 'f2f2f2f2-0000-4000-8000-000000000001'), '{"status": "deleted", "photo_urls": []}|null', 'E8 a request-linked movement is deleted and the request link is cleared');

-- ============================================================================================================
-- F. catalog
-- ============================================================================================================
-- catches: a DEFINER function without a pinned search_path / lock_timeout, or callable by anon / PUBLIC
select is((select count(*)::int from pg_proc p where p.pronamespace = 'public'::regnamespace and p.proname in ('gm_edit_movement', 'gm_extend_borrowed_return', 'gm_delete_movement', 'gm_clear_untrusted_movement', 'gm_adjudicate_request_link')
            and p.prosecdef and p.proconfig @> array['search_path=public, pg_temp', 'lock_timeout=5s'] and cardinality(p.proconfig) = 2
            and has_function_privilege('authenticated', p.oid, 'execute') and not has_function_privilege('anon', p.oid, 'execute') and not has_function_privilege('public', p.oid, 'execute')), 5,
  'F1 the five entry points are DEFINER, search_path + lock_timeout pinned, EXECUTE for authenticated only');
select is((select count(*)::int from pg_proc p where p.pronamespace = 'public'::regnamespace and p.proname in ('_gm_require', '_gm_actor_role', '_gm_today_pht')
            and p.prosecdef and p.proconfig = array['search_path=public, pg_temp'] and not has_function_privilege('authenticated', p.oid, 'execute') and not has_function_privilege('anon', p.oid, 'execute') and not has_function_privilege('public', p.oid, 'execute')), 3,
  'F2 the three helpers are DEFINER with a pinned search_path and no session EXECUTE');
select is((select count(*)::int from pg_proc p where p.pronamespace = 'public'::regnamespace and p.proname in ('gm_edit_movement', 'gm_extend_borrowed_return', 'gm_delete_movement', 'gm_clear_untrusted_movement', 'gm_adjudicate_request_link')
            and p.prosrc ~ 'BEGIN\s+PERFORM public\._gm_require\('), 5, 'F3 _gm_require is the first statement of every entry point (before any lock or read)');
-- F4 VOLATILE catches (R4-S1): a STABLE guard would reuse the statement snapshot and miss a hold committed while the DELETE waited on its FOR KEY SHARE lock.
select is((select count(*)::int from pg_proc p where p.pronamespace = 'public'::regnamespace and p.proname = 'gm_guard_held_movement_delete' and p.provolatile = 'v' and p.prosecdef and p.proconfig = array['search_path=public, pg_temp']
            and not has_function_privilege('authenticated', p.oid, 'execute') and not has_function_privilege('anon', p.oid, 'execute') and not has_function_privilege('public', p.oid, 'execute'))
          + (select count(*)::int from pg_trigger t where t.tgrelid = 'public.guard_movement_reports'::regclass and t.tgname = 'gm_held_movement_delete' and t.tgenabled = 'O' and not t.tgisinternal), 2,
  'F4 the held-movement delete trigger exists and its function is VOLATILE (fresh snapshot after a FOR KEY SHARE wait), DEFINER with a pinned search_path and no session EXECUTE');

select is((select count(*)::int from pg_proc p where p.pronamespace = 'public'::regnamespace and p.proname = 'gm_guard_hold_target_lock' and p.prosecdef and p.proconfig = array['search_path=public, pg_temp']
            and not has_function_privilege('authenticated', p.oid, 'execute') and not has_function_privilege('anon', p.oid, 'execute') and not has_function_privilege('public', p.oid, 'execute'))
          + (select count(*)::int from pg_trigger t where t.tgrelid = 'public.gm_untrusted_movements'::regclass and t.tgname = 'gm_hold_target_lock' and t.tgenabled = 'O' and not t.tgisinternal)
          + (select count(*)::int from pg_trigger t where t.tgrelid = 'public.guard_movement_reports'::regclass and t.tgname = 'gm_held_movement_rekey' and t.tgenabled = 'O' and not t.tgisinternal), 3,
  'F5 the hold-insert lock trigger and the held-movement id-change trigger exist and the lock function is DEFINER with a pinned search_path and no session EXECUTE');

-- catches (R3-B1): a REPEATABLE READ / SERIALIZABLE transaction whose old snapshot misses a hold committed after it began deleting or re-keying the movement. The isolation level cannot change mid-transaction, so the refusal is asserted from the function body (the trigger only fires in the delete / id-change paths).
select is((select count(*)::int from pg_proc p where p.pronamespace = 'public'::regnamespace and p.proname = 'gm_guard_held_movement_delete'
            and p.prosrc ~ 'BEGIN\s+IF current_setting\(''transaction_isolation''\) <> ''read committed'' THEN\s+RAISE EXCEPTION USING ERRCODE = ''P0001'', MESSAGE = ''movement_delete_isolation'),
          1, 'F6 the held-movement guard refuses a delete / id change outside READ COMMITTED, before it reads the holds');

-- catches (#244 R2-B1): the old 2-argument form left callable beside the version-checked one (a clear with no version check)
select is((select to_regprocedure('public.gm_clear_untrusted_movement(uuid, text)') is null), true, 'F7 the 2-argument gm_clear_untrusted_movement no longer exists');
select is((select has_function_privilege('anon', 'public.gm_clear_untrusted_movement(uuid, text, bigint, jsonb)', 'execute') or has_function_privilege('service_role', 'public.gm_clear_untrusted_movement(uuid, text, bigint, jsonb)', 'execute')), false, 'F8 anon and service_role have no EXECUTE on the version-checked clear');
select is((select to_regprocedure('public.gm_clear_untrusted_movement(uuid, text, timestamptz)') is null), true, 'F8b the updated_at-versioned gm_clear_untrusted_movement no longer exists (#256: no clear compares updated_at any more)');
-- F9 (#244 CI fix): the service role may read the hold list (the embed probe), never write it; anon still has nothing.
select is(has_table_privilege('service_role', 'public.gm_untrusted_movements', 'select'), true, 'F9a service_role can SELECT gm_untrusted_movements');
select is((has_table_privilege('service_role', 'public.gm_untrusted_movements', 'insert') or has_table_privilege('service_role', 'public.gm_untrusted_movements', 'update') or has_table_privilege('service_role', 'public.gm_untrusted_movements', 'delete')), false, 'F9b service_role cannot INSERT, UPDATE or DELETE gm_untrusted_movements');
select is(has_table_privilege('anon', 'public.gm_untrusted_movements', 'select'), false, 'F9c anon cannot SELECT gm_untrusted_movements');

-- ============================================================================================================
-- G. the held clear's version (#256) and its audit row (#252)
-- ============================================================================================================
reset role;
insert into public.employees (id, employee_type, status, detachment_id) select pg_temp.g(n), 'guard', 'on_duty', pg_temp.d(1) from generate_series(31, 35) n;
select pg_temp.mv(31, 'on_sick_leave', 'acknowledged');   -- reviewed, then moved by a review transition (gm_apply_update: no updated_at stamp)
select pg_temp.mv(32, 'on_sick_leave', 'acknowledged');   -- reviewed, then moved by the store merge / loan return shape (a plain store write: no updated_at stamp)
select pg_temp.mv(33, 'on_sick_leave', 'acknowledged');   -- reviewed and untouched: clears, with exactly one audit row
select pg_temp.mv(34, 'on_sick_leave', 'acknowledged');   -- refused clears: no audit row
select pg_temp.mv(35, 'on_sick_leave', 'acknowledged');   -- a write that changes nothing must not move the version
insert into public.gm_untrusted_movements (movement_id, reason) values (pg_temp.m(31), 'pgtap'), (pg_temp.m(32), 'pgtap'), (pg_temp.m(33), 'pgtap'), (pg_temp.m(34), 'pgtap');
select set_config('gm.rev31', (select rev::text from public.guard_movement_reports where id = pg_temp.m(31)), true);
select set_config('gm.rev32', (select rev::text from public.guard_movement_reports where id = pg_temp.m(32)), true);
select set_config('gm.rev33', (select rev::text from public.guard_movement_reports where id = pg_temp.m(33)), true);
select set_config('gm.rev34', (select rev::text from public.guard_movement_reports where id = pg_temp.m(34)), true);
select set_config('gm.upd31', (select updated_at::text from public.guard_movement_reports where id = pg_temp.m(31)), true);
select set_config('gm.upd32', (select updated_at::text from public.guard_movement_reports where id = pg_temp.m(32)), true);
-- the writers the old updated_at check could not see: a review transition and a store write, neither stamps updated_at
select public.gm_apply_update(pg_temp.m(31), 'acknowledged', '{"reviewer_notes":"moved by a later review"}'::jsonb);
update public.guard_movement_reports set detachment_id = pg_temp.d(2) where id = pg_temp.m(32);
-- a write that changes nothing, and a write that tries to set the version itself
update public.guard_movement_reports set notes = notes where id = pg_temp.m(35);
update public.guard_movement_reports set rev = 99 where id = pg_temp.m(35);
set local role authenticated;
select pg_temp.as_user(1);
insert into t_r values ('g_stale31', pg_temp.try(format('select public.gm_clear_untrusted_movement(%L, %L, %L, ''{"ip":"198.51.100.7","user_agent":"pgtap-agent"}''::jsonb)::text', pg_temp.m(31), 'note', current_setting('gm.rev31'))));
insert into t_r values ('g_stale32', pg_temp.try(format('select public.gm_clear_untrusted_movement(%L, %L, %L, ''{"ip":"198.51.100.7","user_agent":"pgtap-agent"}''::jsonb)::text', pg_temp.m(32), 'note', current_setting('gm.rev32'))));
reset role;
insert into t_r values ('g_open_stale', (select count(*)::text from public.gm_untrusted_movements where movement_id in (pg_temp.m(31), pg_temp.m(32)) and cleared_at is null));
insert into t_r values ('g_audit_stale', (select count(*)::text from public.audit_log where action = 'guard_movement.held_clear' and resource_id in (pg_temp.m(31)::text, pg_temp.m(32)::text)));
select set_config('gm.rev31b', (select rev::text from public.guard_movement_reports where id = pg_temp.m(31)), true);
set local role authenticated;
select pg_temp.as_user(1);
insert into t_r values ('g_fresh31', pg_temp.try(format('select public.gm_clear_untrusted_movement(%L, %L, %L, jsonb_build_object(''ip'', 5, ''user_agent'', repeat(''x'', 600)))::text', pg_temp.m(31), 'rechecked', current_setting('gm.rev31b'))));
insert into t_r values ('g_clear33', pg_temp.try(format('select public.gm_clear_untrusted_movement(%L, %L, %L, ''{"ip":"198.51.100.7","user_agent":"pgtap-agent"}''::jsonb)::text', pg_temp.m(33), 'checked on paper', current_setting('gm.rev33'))));
insert into t_r values ('g_clear33_again', pg_temp.try(format('select public.gm_clear_untrusted_movement(%L, %L, %L, ''{"ip":"198.51.100.7","user_agent":"pgtap-agent"}''::jsonb)::text', pg_temp.m(33), 'again', current_setting('gm.rev33'))));
-- refused clears write no audit row: not a super admin, a blank note, a stale version, no version
select pg_temp.as_user(2);
insert into t_r values ('g_ref_ed', pg_temp.try(format('select public.gm_clear_untrusted_movement(%L, %L, %L, ''{"ip":"198.51.100.7","user_agent":"pgtap-agent"}''::jsonb)::text', pg_temp.m(34), 'note', current_setting('gm.rev34'))));
select pg_temp.as_user(1);
insert into t_r values ('g_ref_blank', pg_temp.try(format('select public.gm_clear_untrusted_movement(%L, %L, %L, ''{"ip":"198.51.100.7","user_agent":"pgtap-agent"}''::jsonb)::text', pg_temp.m(34), '  ', current_setting('gm.rev34'))));
insert into t_r values ('g_ref_stale', pg_temp.try(format('select public.gm_clear_untrusted_movement(%L, %L, %L, ''{"ip":"198.51.100.7","user_agent":"pgtap-agent"}''::jsonb)::text', pg_temp.m(34), 'note', (current_setting('gm.rev34')::bigint + 1))));
insert into t_r values ('g_ref_null', pg_temp.try(format('select public.gm_clear_untrusted_movement(%L, %L, null, ''{"ip":"198.51.100.7","user_agent":"pgtap-agent"}''::jsonb)::text', pg_temp.m(34), 'note')));
reset role;
-- catches (#256): a clear released on the strength of a review the movement has since moved past (a review transition; a store merge / loan return write): both still said "cleared"
select is((select v from t_r where k = 'g_stale31') || '|' || (select v from t_r where k = 'g_stale32'), '{"status": "changed"}|{"status": "changed"}', 'G1 a clear with the version reviewed is refused "changed" after a review transition (gm_apply_update) or a store write, neither of which stamps updated_at');
select is((select v from t_r where k = 'g_open_stale') || '|' || (select v from t_r where k = 'g_audit_stale'), '2|0', 'G2 ... and both holds stay open with no audit row');
select is((select updated_at::text = current_setting('gm.upd31') from public.guard_movement_reports where id = pg_temp.m(31)) and (select updated_at::text = current_setting('gm.upd32') from public.guard_movement_reports where id = pg_temp.m(32)), true, 'G3 (the premise) neither of those writes moved updated_at, which the old check compared');
select is((select v from t_r where k = 'g_fresh31'), '{"status": "cleared"}', 'G4 the same movement clears with the version read after those writes');
-- catches (#252): a committed clear whose audit row is written by the app afterwards (best effort) can be lost for good; the row is written in the clear's own transaction, once
select is((select v from t_r where k = 'g_clear33') || '|' || (select v from t_r where k = 'g_clear33_again'), '{"status": "cleared"}|{"status": "not_listed"}', 'G5 a fresh clear clears; clearing again is not_listed');
select is((select count(*)::int from public.audit_log where action = 'guard_movement.held_clear' and resource_id = pg_temp.m(33)::text), 1, 'G6 the clear wrote exactly one audit row (the second, not_listed call wrote none)');
select is((select a.actor_id::text || '|' || a.actor_role || '|' || a.resource_type || '|' || a.metadata::text || '|' || coalesce(a.ip, 'null') || '|' || coalesce(a.user_agent, 'null') from public.audit_log a where a.action = 'guard_movement.held_clear' and a.resource_id = pg_temp.m(33)::text),
          pg_temp.uid(1)::text || '|super_admin|guard_movement_report|' || jsonb_build_object('movement_id', pg_temp.m(33), 'client_hints', jsonb_build_object('ip', '198.51.100.7', 'user_agent', 'pgtap-agent'))::text || '|null|null',
          'G7 the row has the shape logAuditEvent wrote (the caller, role super_admin, resource guard_movement_report, metadata {movement_id}) plus the caller-reported request hints under metadata.client_hints, never in the trusted ip / user_agent columns');
select is((select a.metadata -> 'client_hints' from public.audit_log a where a.action = 'guard_movement.held_clear' and a.resource_id = pg_temp.m(31)::text),
          jsonb_build_object('user_agent', repeat('x', 512)), 'G7b a hint that is not a string is dropped and an over-long one is cut to 512 characters');
select is((select count(*)::int from public.audit_log where action = 'guard_movement.held_clear' and resource_id = pg_temp.m(31)::text), 1, 'G8 the clear that followed the refused one wrote its single row');
select is((select left(v, 5) from t_r where k = 'g_ref_ed') || '|' || (select left(v, 5) from t_r where k = 'g_ref_blank') || '|' || (select v from t_r where k = 'g_ref_stale') || '|' || (select left(v, 5) from t_r where k = 'g_ref_null'),
          '42501|22023|{"status": "changed"}|22023', 'G9 not a super admin, a blank note, a stale version and no version are all refused');
select is((select count(*)::int from public.audit_log where action = 'guard_movement.held_clear' and resource_id = pg_temp.m(34)::text) || '|' || (select count(*)::int from public.gm_untrusted_movements where movement_id = pg_temp.m(34) and cleared_at is null), '0|1', 'G10 a refused clear writes no audit row and leaves the hold open');
select is((select rev from public.guard_movement_reports where id = pg_temp.m(35)), 1::bigint, 'G11 a write that changes nothing, or one that sets rev itself, does not move the version (and a no-op leaves no audit-trail noise)');
select is((select rev from public.guard_movement_reports where id = pg_temp.m(31)) > current_setting('gm.rev31')::bigint, true, 'G12 a real write moves the version');

-- catches (#302): a background stamp (discipline notice claim / release / back-off / finish, arrival sweep notified-at) moved rev, so a super admin's Clear with the version the page read answered "changed" for a movement nobody had edited
select set_config('gm.rev35', (select rev::text from public.guard_movement_reports where id = pg_temp.m(35)), true);
update public.guard_movement_reports set discipline_notice_claim = gen_random_uuid(), discipline_notice_claimed_at = now(), discipline_notice_attempts = 2, discipline_notice_next_attempt_at = now() + interval '1 hour',
  discipline_notice_sent_at = now(), arrival_overdue_notified_at = now(), arrival_escalation_supervisor_at = now(), arrival_escalated_notified_at = now(), arrival_reminder_sent_at = now() where id = pg_temp.m(35);
select is((select rev from public.guard_movement_reports where id = pg_temp.m(35)), current_setting('gm.rev35')::bigint, 'G13 a worker-only write of the notice outbox and arrival stamps leaves rev unchanged');
select is((select count(*)::int from public.guard_movement_audit where movement_id = pg_temp.m(35) and op = 'update' and 'rev' = any(changed_fields)), 0, 'G14 ... and rev is not in the audit trail changed_fields of that write');
select is((select count(*)::int from public.guard_movement_audit where movement_id = pg_temp.m(35) and op = 'update' and 'discipline_notice_attempts' = any(changed_fields)), 1, 'G15 ... while the stamp itself is still audited');
-- a stamp together with a real change still moves the version
update public.guard_movement_reports set arrival_reminder_sent_at = now() + interval '1 minute', notes = 'real edit' where id = pg_temp.m(35);
select is((select rev from public.guard_movement_reports where id = pg_temp.m(35)), current_setting('gm.rev35')::bigint + 1, 'G16 a stamp written together with a real column change still moves the version by one');

select * from finish();
rollback;
