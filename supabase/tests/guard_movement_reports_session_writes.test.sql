-- #2900 PR 8 (migration 20270201110000_gm_reports_revoke_session_writes.sql): a session role can no longer write public.guard_movement_reports, the cutover scan lists the two forged shapes, and every
-- legitimate session writer is a DEFINER entry point. Real session roles (`set local role` + request.jwt.claims). Modelled on sa_soundoffs_revoke_session_writes.test.sql. Run by `supabase test db`.
-- Each case names the production failure it catches. Synthetic fixtures only; everything rolls back.
begin;
create extension if not exists pgtap with schema extensions;
select no_plan();

-- ---- users: 1 super admin, 2 Deployment editor (not super), 3 HR editor (no Deployment right), 4 Manhour editor (no Deployment right), 5 supervisor on the roster of D1, 6 read-only-Deployment admin
insert into auth.users (id, email, aud, role) select ('a8a8a8a8-0000-4000-8000-0000000000a' || n)::uuid, 'pgtap-gmr' || n || '@pgtap.invalid', 'authenticated', 'authenticated' from generate_series(1, 6) n;
update public.profiles set roles = array['admin', 'super_admin'], status = 'active' where id = 'a8a8a8a8-0000-4000-8000-0000000000a1';
update public.profiles set roles = array['admin'], admin_classifications = array['deployment'], status = 'active' where id = 'a8a8a8a8-0000-4000-8000-0000000000a2';
update public.profiles set roles = array['admin'], admin_classifications = array['hr'], status = 'active' where id = 'a8a8a8a8-0000-4000-8000-0000000000a3';
update public.profiles set roles = array['admin'], admin_classifications = array['manhour'], status = 'active' where id = 'a8a8a8a8-0000-4000-8000-0000000000a4';
update public.profiles set roles = array['supervisor'], status = 'active' where id = 'a8a8a8a8-0000-4000-8000-0000000000a5';
update public.profiles set roles = array['admin'], admin_classifications = array['accounting'], status = 'active' where id = 'a8a8a8a8-0000-4000-8000-0000000000a6';
insert into public.admin_section_restrictions (classification, section_key, restricted_action) values
  ('accounting', 'deployment', 'write'), ('hr', 'deployment', 'write'), ('hr', 'manhour', 'write'), ('manhour', 'deployment', 'write'), ('manhour', 'human-resources', 'write')
  on conflict do nothing;

insert into public.clients (id, name) values ('c8c8c8c8-0000-4000-8000-000000000001', 'pgTAP GMR Client');
insert into public.detachments (id, name, area, city, client_id, start_date) values
  ('d8d8d8d8-0000-4000-8000-000000000001', 'pgTAP GMR D1', 'NCR', 'Pgtap City', 'c8c8c8c8-0000-4000-8000-000000000001', '2025-01-01'),
  ('d8d8d8d8-0000-4000-8000-000000000002', 'pgTAP GMR D2', 'NCR', 'Pgtap City', 'c8c8c8c8-0000-4000-8000-000000000001', '2025-01-01');
insert into public.detachment_posts (id, detachment_id, post_code, post_name) values ('b8b8b8b8-0000-4000-8000-000000000002', 'd8d8d8d8-0000-4000-8000-000000000002', 'P1', 'Post 1');

create function pg_temp.g(n int) returns uuid language sql immutable as $f$ select ('e8e8e8e8-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid $f$;
create function pg_temp.m(n int) returns uuid language sql immutable as $f$ select ('b9b9b9b9-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid $f$;
create function pg_temp.d(n int) returns uuid language sql immutable as $f$ select ('d8d8d8d8-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid $f$;
create function pg_temp.uid(n int) returns uuid language sql immutable as $f$ select ('a8a8a8a8-0000-4000-8000-0000000000a' || n)::uuid $f$;
create function pg_temp.as_user(n int) returns void language sql as $f$ select set_config('request.jwt.claims', '{"sub":"a8a8a8a8-0000-4000-8000-0000000000a' || n || '","role":"authenticated"}', true) $f$;
-- a statement as the current role: 'ok:<rows>' or its SQLSTATE (its own writes roll back on a raise)
create function pg_temp.try(p_sql text) returns text language plpgsql as $f$
declare n int;
begin execute p_sql; get diagnostics n = row_count; return 'ok:' || n; exception when others then return sqlstate; end $f$;
-- a query returning one value as text, or its SQLSTATE
create function pg_temp.q(p_sql text) returns text language plpgsql as $f$
declare r text;
begin execute p_sql into r; return coalesce(r, 'null'); exception when others then return sqlstate; end $f$;
create function pg_temp.snap(p_mid uuid) returns text language sql as $f$ select coalesce((select to_jsonb(m)::text from public.guard_movement_reports m where m.id = p_mid), 'gone') $f$;
-- a movement as the owner; p_actor (a user number, or null) is recorded as the actor of its insert audit event, p_ins (default p_created) as its time (the audit time is what the scan trusts, created_at is session-writable)
create function pg_temp.mv(n int, p_guard int, p_type text, p_review text, p_applied boolean, p_actor int default null, p_created timestamptz default now(), p_sub int default 1, p_ins timestamptz default null) returns void language plpgsql as $f$
begin
  insert into public.guard_movement_reports (id, guard_id, detachment_id, movement_type, effective_date, review_status, submitted_by, applied_to_status, prior_status, created_at)
    values (pg_temp.m(n), pg_temp.g(p_guard), pg_temp.d(1), p_type, '2026-12-01', p_review, pg_temp.uid(p_sub), p_applied, case when p_applied then 'on_duty' end, p_created);
  update public.guard_movement_audit set changed_by = case when p_actor is null then null else pg_temp.uid(p_actor) end, changed_at = coalesce(p_ins, p_created) where movement_id = pg_temp.m(n) and op = 'insert';
end $f$;

insert into public.employees (id, employee_type, status, detachment_id) select pg_temp.g(n), 'guard', 'on_duty', pg_temp.d(1) from generate_series(1, 36) n;
insert into public.employees (id, employee_type, status, detachment_id, user_id) values (pg_temp.g(40), 'supervisor', 'on_duty', pg_temp.d(1), pg_temp.uid(5));
insert into public.detachment_supervisors (detachment_id, employee_id) values (pg_temp.d(1), pg_temp.g(40));
update public.employees set created_at = now() - interval '5 days' where id = pg_temp.g(12);

-- the row every denial case aims at, and a pending row the supervisor filed (read back as the positive arm)
select pg_temp.mv(1, 1, 'on_sick_leave', 'acknowledged', true);
select pg_temp.mv(2, 2, 'on_sick_leave', 'pending', false, null, now(), 5);
-- an approved request whose movement is DEAD (not applied) and one whose movement is IN FORCE: the guard_requests delete trigger locks the movement FOR SHARE as the session
select pg_temp.mv(3, 3, 'on_sick_leave', 'pending', false);
select pg_temp.mv(4, 4, 'on_sick_leave', 'acknowledged', true);
insert into public.guard_requests (id, request_type, status, subject_guard_id, filing_supervisor_id, detachment_id, start_date, date_submitted, materialized_movement_id) values
  ('f8f8f8f8-0000-4000-8000-000000000003', 'transfer', 'approved', pg_temp.g(3), pg_temp.uid(5), pg_temp.d(1), '2026-12-01', '2026-11-30', pg_temp.m(3)),
  ('f8f8f8f8-0000-4000-8000-000000000004', 'transfer', 'approved', pg_temp.g(4), pg_temp.uid(5), pg_temp.d(1), '2026-12-01', '2026-11-30', pg_temp.m(4));

-- cutover-scan fixtures (shape a: new_guard; shape b: every applied loan); the actor of each insert audit event is the fifth argument of mv(). Inside the window NO actor is trusted (owner decision 4, 2026-12-07,
-- fail closed): every row of either shape whose applying event has an actor is LISTED; only an actorless event and a row applied before the window stay out.
select pg_temp.mv(10, 5, 'on_sick_leave', 'acknowledged', true, null, now() - interval '3 days');   -- an earlier movement of guard 5 ...
select pg_temp.mv(11, 5, 'new_guard', 'acknowledged', true, 3);                                         -- ... so this new_guard by the HR editor is LISTED (a)
select pg_temp.mv(12, 12, 'new_guard', 'acknowledged', true, 3);                                        -- guard 12's employee row is 5 days older than the movement: LISTED (a)
select pg_temp.mv(13, 6, 'on_sick_leave', 'acknowledged', true, null, now() - interval '3 days');
select pg_temp.mv(14, 6, 'new_guard', 'acknowledged', true, 2);                                         -- the same shape by a Deployment editor: LISTED (rights at write time cannot be proven; a super admin clears it)
select pg_temp.mv(15, 7, 'on_sick_leave', 'acknowledged', true, null, now() - interval '3 days');
select pg_temp.mv(16, 7, 'new_guard', 'acknowledged', true, null);                                      -- the same shape with no actor (service / cron / import): NOT listed
select pg_temp.mv(17, 8, 'new_guard', 'acknowledged', true, 3);                                         -- the legitimate hr_create_employee_v2 shape (fresh guard, no other movement) by the same HR editor: NOT listed (not the shape)
select pg_temp.mv(18, 9, 'on_duty_borrowed', 'borrowed', true, 4);   -- a loan by the Manhour editor: LISTED (no actor is trusted)
select pg_temp.mv(19, 10, 'on_duty_borrowed', 'borrowed', true, 2);                                     -- by a Deployment editor: LISTED
select pg_temp.mv(20, 11, 'on_duty_borrowed', 'borrowed', true, null);                                  -- no actor: NOT listed
select pg_temp.mv(21, 13, 'on_duty_borrowed', 'borrowed', true, 3);   -- by the HR editor WITH a relief coverage row for the same guard: LISTED (dar_relief_coverage is session-writable: a link proves nothing about who filed the loan)
select pg_temp.mv(26, 21, 'on_duty_borrowed', 'borrowed', true, 3);   -- a loan with no coverage row by the HR editor: LISTED (b)
insert into public.dar_entries (id, detachment_id, post_id, work_date, shift, status_code, draft_or_submitted) values ('d9d9d9d9-0000-4000-8000-000000000001', pg_temp.d(2), 'b8b8b8b8-0000-4000-8000-000000000002', '2026-12-01', 'DS', 'present', 'draft');
insert into public.dar_relief_coverage (dar_entry_id, relief_guard_id, source_detachment_id, relief_arrived_at, relief_movement_id) values ('d9d9d9d9-0000-4000-8000-000000000001', pg_temp.g(13), pg_temp.d(1), now(), pg_temp.m(21));

create temp table t_s(k text primary key, v text);
grant all on t_s to authenticated, anon;
insert into t_s values ('m1', pg_temp.snap(pg_temp.m(1))), ('m2', pg_temp.snap(pg_temp.m(2)));

-- ============================================================================================================
-- A. privileges (two vocabularies), column ACLs, the table ACL
-- ============================================================================================================
-- catches: a table privilege left behind for a session role (the revoke is the whole point of the PR)
select is((select array_agg(p order by p) from unnest(array['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER']) p where has_table_privilege('authenticated', 'public.guard_movement_reports', p)),
  array['SELECT'], 'A1 authenticated holds SELECT and no other table privilege on guard_movement_reports');
select is((select count(*) from unnest(array['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER']) p where has_table_privilege('anon', 'public.guard_movement_reports', p)), 0::bigint,
  'A2 anon holds nothing on guard_movement_reports (hard rule h30)');
select is((select bool_and(has_table_privilege('service_role', 'public.guard_movement_reports', p)) from unnest(array['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER']) p), true,
  'A3 service_role keeps every table privilege (cron, sweeps, IAS correction)');
-- has_column_privilege knows only SELECT, INSERT, UPDATE, REFERENCES (DELETE / TRUNCATE / TRIGGER are table-only); it also answers true from a table-level grant, so 0 means none at either level
-- catches: a column-level INSERT / UPDATE grant that survives the table-level revoke
select is((select count(*) from pg_attribute a cross join unnest(array['INSERT', 'UPDATE', 'REFERENCES']) p
            where a.attrelid = 'public.guard_movement_reports'::regclass and a.attnum > 0 and not a.attisdropped and has_column_privilege('authenticated', a.attrelid, a.attname, p)), 0::bigint,
  'A4 no column of guard_movement_reports is INSERT / UPDATE / REFERENCES-able by authenticated');
select is((select count(*) from pg_attribute a cross join unnest(array['SELECT', 'INSERT', 'UPDATE', 'REFERENCES']) p
            where a.attrelid = 'public.guard_movement_reports'::regclass and a.attnum > 0 and not a.attisdropped and has_column_privilege('anon', a.attrelid, a.attname, p)), 0::bigint,
  'A5 no column of guard_movement_reports is reachable by anon');
select is((select count(*) from pg_attribute a cross join lateral aclexplode(a.attacl) x where a.attrelid = 'public.guard_movement_reports'::regclass and a.attacl is not null
            and (x.grantee = 0 or x.grantee = 'anon'::regrole::oid or x.grantee = 'authenticated'::regrole::oid)), 0::bigint, 'A6 pg_attribute.attacl has no entry for authenticated, anon or PUBLIC');
select is((select count(*) from pg_class c cross join lateral aclexplode(c.relacl) x where c.oid = 'public.guard_movement_reports'::regclass and x.grantee = 0), 0::bigint,
  'A7 the table ACL has no PUBLIC entry (it would reach anon and authenticated)');
select is((select relrowsecurity and not relforcerowsecurity from pg_class where oid = 'public.guard_movement_reports'::regclass), true, 'A8 RLS stays on and is not forced (the DEFINER entry points write as the owner)');
-- catches: a policy dropped by mistake (the plan keeps all 11, inert, so a rollback GRANT restores behaviour exactly)
select is((select count(*) from pg_policy where polrelid = 'public.guard_movement_reports'::regclass), 11::bigint, 'A9 the 11 policies are kept on purpose');

-- ============================================================================================================
-- B. the exact writer table: every public function whose source writes the table, its mode and who can execute it
-- ============================================================================================================
-- catches: a new writer nobody listed, an INVOKER writer a session can call (permission denied after the revoke), an entry point that lost DEFINER, a helper / core that gained a session grant
select is((select array_agg(p.oid::regprocedure::text || ' | ' || case when p.prosecdef then 'definer' else 'invoker' end || ' | ' || case when has_function_privilege('authenticated', p.oid, 'EXECUTE') then 'session' else 'owner-only' end order by p.oid::regprocedure::text)
            from pg_proc p where p.pronamespace = 'public'::regnamespace and p.prokind in ('f', 'p')
             and p.prosrc ~* '(insert\s+into|update|delete\s+from|merge\s+into|truncate(\s+table)?(\s+only)?)\s+(public\.)?guard_movement_reports\M'),
  array[
    '_backfill_import_returns() | definer | owner-only',
    '_gm_file_movement_core(jsonb) | definer | owner-only',
    '_reseed_employees_run(jsonb,boolean,date,bigint) | definer | owner-only',
    '_resignation_overdue_movement_impl(date) | definer | owner-only',
    'apply_awol_unverified(uuid,uuid) | definer | owner-only',
    'bulk_apply_guard_movement(uuid[],text,date,text,uuid,date) | definer | session',
    'bulk_undo_guard_movement_rows(uuid[],uuid[],boolean,text) | definer | session',
    'close_stale_leave_returns(boolean) | definer | owner-only',
    'cron_return_due_borrowed() | definer | owner-only',
    'gm_apply_update(uuid,text,jsonb) | invoker | owner-only',
    'gm_commit_transition(jsonb) | invoker | owner-only',
    'gm_delete_movement(uuid) | definer | session',
    'gm_edit_movement(uuid,jsonb) | definer | session',
    'gm_extend_borrowed_return(uuid,date) | definer | session',
    'gm_return_borrowed(uuid,boolean,text) | definer | session',
    'gm_revert_request_bound(uuid,text,jsonb,jsonb,boolean,text,uuid,uuid) | definer | session',
    'gm_revert_request_restoring_guard(uuid,text,jsonb,jsonb,uuid,uuid,boolean,boolean,text,uuid) | invoker | owner-only',
    'gm_review_movement(jsonb) | definer | session',
    'gm_submit_movement(jsonb) | definer | session',
    'hr_create_employee_v2(jsonb,text) | definer | owner-only',   -- #3383 file B: the app creates through hr_create_employee_v3 (a wrapper that holds no guard_movement_reports write of its own)
    'materialize_one_request(uuid,text) | definer | session',
    'merge_detachment(uuid,uuid) | definer | owner-only',
    'retry_ias_void_source_cleanup(uuid,uuid,jsonb,text) | invoker | owner-only',
    'revert_awol_unverified(uuid) | definer | owner-only',
    'rewrite_storage_array_refs(text,text,text,text) | definer | owner-only'],
  'B1 the writer table is exactly the planned set, with the planned mode and grantees');
-- catches: an INVOKER function a session can execute that writes or locks the table (a lock FOR UPDATE / SHARE needs UPDATE, which the session no longer has)
select is((select count(*) from pg_proc p where p.pronamespace = 'public'::regnamespace and p.prokind in ('f', 'p') and not p.prosecdef
            and (has_function_privilege('authenticated', p.oid, 'EXECUTE') or has_function_privilege('anon', p.oid, 'EXECUTE'))
            and (p.prosrc ~* '(insert\s+into|update|delete\s+from|merge\s+into|truncate(\s+table)?(\s+only)?)\s+(public\.)?guard_movement_reports\M'
                 or p.prosrc ~* 'lock\s+table\s+(only\s+)?(public\.)?guard_movement_reports\M'
                 or p.prosrc ~* 'guard_movement_reports\M[^;]*\mfor\s+(no\s+key\s+)?(update|share)\M')), 0::bigint,
  'B2 no session-executable SECURITY INVOKER function writes or locks guard_movement_reports');
select is((select count(*) from pg_proc p where p.pronamespace = 'public'::regnamespace and p.proname = any(array['gm_commit_transition', 'gm_apply_update', 'gm_revert_request_restoring_guard', 'hr_create_employee', 'hr_create_employee_v2', '_gm_cutover_untrusted_scan'])
            and (has_function_privilege('authenticated', p.oid, 'EXECUTE') or has_function_privilege('anon', p.oid, 'EXECUTE') or has_function_privilege('service_role', p.oid, 'EXECUTE') and p.proname = '_gm_cutover_untrusted_scan')), 0::bigint,
  'B3 the owner-only cores, the retired entry points and the scan have no session EXECUTE (the scan has none for service_role either)');

-- ============================================================================================================
-- C. the helper restated without the HR branch, config intact
-- ============================================================================================================
-- catches: a restatement that dropped a setting (search_path "" / lock_timeout 5s), became INVOKER, or still carries the dead HR branch
select is((select p.proconfig from pg_proc p where p.oid = 'public.gm_admin_insert_allowed(uuid, uuid, text, text, boolean, text, uuid, uuid, uuid, date, uuid)'::regprocedure), array['search_path=""', 'lock_timeout=5s'],
  'C1 gm_admin_insert_allowed keeps search_path "" and lock_timeout 5s');
select is((select p.prosecdef and p.provolatile = 'v' and p.prosrc !~* 'new_guard|created_at <' from pg_proc p where p.oid = 'public.gm_admin_insert_allowed(uuid, uuid, text, text, boolean, text, uuid, uuid, uuid, date, uuid)'::regprocedure), true,
  'C2 gm_admin_insert_allowed is DEFINER, VOLATILE and has no new_guard branch or cutoff literal');

-- ============================================================================================================
-- D. the cutover scan (as the owner: the function is owner-only)
-- ============================================================================================================
-- catches: a scan that trusts an actor by today's rights (a Deployment editor, a Manhour editor, a loan with a same-guard coverage row: none is proof of write-time rights), lists an actorless row, or misses a forged shape
select is(public._gm_cutover_untrusted_scan(), 7, 'D1 the scan lists the seven in-window rows of both shapes whose applying event has an actor');
select is((select array_agg(movement_id order by movement_id) from public.gm_untrusted_movements where reason like 'cutover_shape_%'),
  array[pg_temp.m(11), pg_temp.m(12), pg_temp.m(14), pg_temp.m(18), pg_temp.m(19), pg_temp.m(21), pg_temp.m(26)],
  'D2 listed: the new_guard rows (HR editor beside an earlier movement, aged employee, Deployment editor) and every loan with an actor (Manhour editor, Deployment editor, HR editor with and without a coverage row)');
select is((select string_agg(movement_id::text || ':' || reason || ':' || coalesce(listed_by::text, 'null'), ',' order by movement_id) from public.gm_untrusted_movements where reason like 'cutover_shape_%'),
  pg_temp.m(11)::text || ':cutover_shape_new_guard:null,' || pg_temp.m(12)::text || ':cutover_shape_new_guard:null,' || pg_temp.m(14)::text || ':cutover_shape_new_guard:null,'
  || pg_temp.m(18)::text || ':cutover_shape_relief_loan:null,' || pg_temp.m(19)::text || ':cutover_shape_relief_loan:null,' || pg_temp.m(21)::text || ':cutover_shape_relief_loan:null,'
  || pg_temp.m(26)::text || ':cutover_shape_relief_loan:null', 'D3 reasons as designed, listed_by NULL');
-- catches: a scan that is not idempotent (a re-run, or a new owner go after a lock timeout, must not duplicate or fail)
select is(public._gm_cutover_untrusted_scan(), 0, 'D4 a second run lists nothing new');
select is((select count(*) from public.gm_untrusted_movements where movement_id = any(array[pg_temp.m(16), pg_temp.m(17), pg_temp.m(20)])), 0::bigint,
  'D5 not listed: the actorless new_guard, the legitimate v2 shape (not the shape), the actorless loan (service / cron / import)');

-- born pending (filed by the supervisor through gm_submit_movement), then applied by a reviewer: the forged-insert test looks at the actor who made the row APPLIED, not at the insert actor
-- catches: a loan or new_guard applied in the window by a person whose rights at write time are unprovable (owner decision 4: fail closed, a super admin clears it) slipping through because the reviewer is a Deployment editor today;
-- and a row that was never applied (still pending) being listed
select pg_temp.mv(22, 17, 'on_duty_borrowed', 'pending', false, 5);
update public.guard_movement_reports set review_status = 'borrowed', applied_to_status = true, prior_status = 'on_duty', reviewer_id = pg_temp.uid(2) where id = pg_temp.m(22);
update public.guard_movement_audit set changed_by = pg_temp.uid(2) where movement_id = pg_temp.m(22) and op = 'update';
select pg_temp.mv(23, 18, 'on_sick_leave', 'acknowledged', true, null, now() - interval '3 days');
select pg_temp.mv(24, 18, 'new_guard', 'pending', false, 5);
update public.guard_movement_reports set review_status = 'acknowledged', applied_to_status = true, prior_status = 'on_duty', reviewer_id = pg_temp.uid(2) where id = pg_temp.m(24);
update public.guard_movement_audit set changed_by = pg_temp.uid(2) where movement_id = pg_temp.m(24) and op = 'update';
-- the same born-pending loan applied by the HR editor
select pg_temp.mv(25, 19, 'on_duty_borrowed', 'pending', false, 5);
update public.guard_movement_reports set review_status = 'borrowed', applied_to_status = true, prior_status = 'on_duty', reviewer_id = pg_temp.uid(3) where id = pg_temp.m(25);
update public.guard_movement_audit set changed_by = pg_temp.uid(3) where movement_id = pg_temp.m(25) and op = 'update';
select pg_temp.mv(30, 24, 'on_duty_borrowed', 'pending', false, 5);   -- a pending loan nobody applied: NOT listed
select is(public._gm_cutover_untrusted_scan(), 3, 'D6 the scan lists the three rows a person made applied in the window (born-pending ones judged by the reviewer''s event)');
select is((select array_agg(movement_id order by movement_id) from public.gm_untrusted_movements where movement_id = any(array[pg_temp.m(22), pg_temp.m(24), pg_temp.m(25), pg_temp.m(30)])), array[pg_temp.m(22), pg_temp.m(24), pg_temp.m(25)],
  'D7 a supervisor''s pending loan / new_guard applied by a Deployment editor is listed (owner decision 4), so is the one applied by the HR editor; the loan nobody applied is not');

-- catches: a missing window rule (a row applied before 2026-12-10 PHT was judged by triage 3.6 against role history), and a super admin's own loan trusted by rank
select pg_temp.mv(27, 20, 'on_duty_borrowed', 'borrowed', true, 3);
update public.guard_movement_audit set changed_at = '2026-12-09 12:00:00+08' where movement_id = pg_temp.m(27);
select pg_temp.mv(29, 23, 'on_duty_borrowed', 'borrowed', true, 1);
select is(public._gm_cutover_untrusted_scan(), 1, 'D8 only the super admin''s in-window loan is newly listed (the pre-window row is not)');
select is((select count(*) from public.gm_untrusted_movements where movement_id = pg_temp.m(27)), 0::bigint, 'D9 not listed: the loan applied before the window');
select is(public._gm_cutover_untrusted_scan(), 0, 'D10 a re-run lists nothing new');

-- catches (R3-F1): a shape-(a) new_guard whose created_at an admin-tier session backdated (the born-state gate leaves an admin's created_at alone) slipping past a scan that reads created_at; the insert audit event is the time
select pg_temp.mv(32, 22, 'on_sick_leave', 'acknowledged', true, null, now() - interval '3 days');
select pg_temp.mv(31, 22, 'new_guard', 'acknowledged', true, 3, '2000-01-01', 1, now());
-- catches (R3-S1): a scan that judges a row by who FILED it instead of who APPLIED it (a person files, the service applies: not listed; the service files, a person applies: listed)
select pg_temp.mv(33, 25, 'on_duty_borrowed', 'pending', false, 5);
update public.guard_movement_reports set review_status = 'borrowed', applied_to_status = true, prior_status = 'on_duty' where id = pg_temp.m(33);
select pg_temp.mv(34, 26, 'on_duty_borrowed', 'pending', false, null);
update public.guard_movement_reports set review_status = 'borrowed', applied_to_status = true, prior_status = 'on_duty', reviewer_id = pg_temp.uid(3) where id = pg_temp.m(34);
update public.guard_movement_audit set changed_by = pg_temp.uid(3) where movement_id = pg_temp.m(34) and op = 'update';
-- catches (R3-B1): a loan a person filed applied and whose id a person then changed: the update is logged under the new id, the applying insert event stays under the old one, so the row looked actorless / unapplied and got no hold
select pg_temp.mv(35, 27, 'on_duty_borrowed', 'borrowed', true, 2);
update public.guard_movement_reports set id = pg_temp.m(36) where id = pg_temp.m(35);
update public.guard_movement_audit set changed_by = pg_temp.uid(2) where movement_id = pg_temp.m(36) and op = 'update';
select is(public._gm_cutover_untrusted_scan(), 3, 'D11 newly listed: the backdated forged new_guard, the person-applied loan, the rekeyed loan');
select is((select array_agg(movement_id order by movement_id) from public.gm_untrusted_movements where movement_id = any(array[pg_temp.m(31), pg_temp.m(32), pg_temp.m(33), pg_temp.m(34), pg_temp.m(35), pg_temp.m(36)])),
  array[pg_temp.m(31), pg_temp.m(34), pg_temp.m(36)],
  'D12 listed: the backdated-created_at new_guard (judged on its insert event), the loan filed by the service and applied by a person, the rekeyed loan; not listed: the earlier actorless movement, the loan a person filed and the service applied');

-- catches (R4-B1): an applied new_guard filed under the id of a DELETED movement (the audit outlives the row): min(insert time) dates it to the deleted insert, 30 days ago, and both age checks pass it
select pg_temp.mv(37, 28, 'on_sick_leave', 'acknowledged', true, null, now() - interval '30 days');
delete from public.guard_movement_reports where id = pg_temp.m(37);
insert into public.guard_movement_reports (id, guard_id, detachment_id, movement_type, effective_date, review_status, submitted_by, applied_to_status, prior_status)
  values (pg_temp.m(37), pg_temp.g(28), pg_temp.d(1), 'new_guard', '2026-12-01', 'acknowledged', pg_temp.uid(1), true, 'on_duty');
update public.guard_movement_audit set changed_by = pg_temp.uid(3) where movement_id = pg_temp.m(37) and op = 'insert' and changed_at = now();
-- catches (R4-B2): a new_guard and another movement of the same guard inserted in one transaction (equal audit time, guard created just now): a strict "earlier" misses the sibling
select pg_temp.mv(38, 29, 'on_sick_leave', 'acknowledged', true, null);
select pg_temp.mv(39, 29, 'new_guard', 'acknowledged', true, 3);
-- catches (R4 security review): an old actorless applied row a person turned into an applied loan inside the window: its applying event stays the old actorless insert, so only the update itself shows the person
select pg_temp.mv(40, 30, 'on_sick_leave', 'acknowledged', true, null, now() - interval '3 days');
update public.guard_movement_reports set movement_type = 'on_duty_borrowed', review_status = 'borrowed' where id = pg_temp.m(40);
update public.guard_movement_audit set changed_by = pg_temp.uid(2) where movement_id = pg_temp.m(40) and op = 'update';
select pg_temp.mv(41, 31, 'on_sick_leave', 'acknowledged', true, null, now() - interval '3 days');   -- control: an old actorless row nobody touched
select is(public._gm_cutover_untrusted_scan(), 3, 'D13 newly listed: the reused-id new_guard, the same-transaction new_guard, the person-retyped loan');
select is((select array_agg(movement_id order by movement_id) from public.gm_untrusted_movements where movement_id = any(array[pg_temp.m(37), pg_temp.m(38), pg_temp.m(39), pg_temp.m(40), pg_temp.m(41)])),
  array[pg_temp.m(37), pg_temp.m(39), pg_temp.m(40)],
  'D14 listed: the reused-id new_guard, the new_guard beside a same-transaction sibling, the retyped loan; not listed: the sibling itself and the untouched old row');

-- catches (R5-B1): an actorless applied movement inserted the day its employee was created (single insert, no sibling, both age checks pass) that a person later retyped to new_guard in the window: it was dropped
-- from the candidates before the person's update was looked at
select pg_temp.mv(42, 32, 'on_sick_leave', 'acknowledged', true, null);
update public.guard_movement_reports set movement_type = 'new_guard' where id = pg_temp.m(42);
update public.guard_movement_audit set changed_by = pg_temp.uid(2) where movement_id = pg_temp.m(42) and op = 'update';
-- catches (R5-F1): a person-inserted new_guard Y (guard whose employee row is 2 days old) rekeyed onto the id of a movement deleted 30 days ago: the id then has exactly one insert event, the deleted row's, 30 days back,
-- so the age checks pass it, and Y's own insert event stays under the old id
update public.employees set created_at = now() - interval '2 days' where id = pg_temp.g(34);
select pg_temp.mv(43, 33, 'on_sick_leave', 'acknowledged', true, null, now() - interval '30 days');
delete from public.guard_movement_reports where id = pg_temp.m(43);
select pg_temp.mv(44, 34, 'new_guard', 'acknowledged', true, 2);
update public.guard_movement_reports set id = pg_temp.m(43) where id = pg_temp.m(44);
update public.guard_movement_audit set changed_by = pg_temp.uid(2) where movement_id = pg_temp.m(43) and op = 'update';
-- control: an actorless applied new_guard born with its new employee, nobody touched it: not the shape, not listed
select pg_temp.mv(45, 35, 'new_guard', 'acknowledged', true, null);
select is(public._gm_cutover_untrusted_scan(), 2, 'D15 newly listed: the person-retyped new_guard, the new_guard rekeyed onto a deleted movement''s id');
select is((select array_agg(movement_id order by movement_id) from public.gm_untrusted_movements where movement_id = any(array[pg_temp.m(42), pg_temp.m(43), pg_temp.m(44), pg_temp.m(45)])),
  array[pg_temp.m(42), pg_temp.m(43)],
  'D16 listed: the retyped new_guard and the rekeyed one (as the deleted id); not listed: the untouched actorless new_guard');

-- catches (R6-B1): a pending new_guard that is its guard's only movement (inserted the day its employee was created, no sibling, id / guard / type untouched) that a person then applied in the window: the applied flag
-- was not part of the candidate update comparison, so no candidate condition held and the person's apply was never looked at
select pg_temp.mv(46, 36, 'new_guard', 'pending', false, null);
update public.guard_movement_reports set review_status = 'acknowledged', applied_to_status = true, prior_status = 'on_duty', reviewer_id = pg_temp.uid(2) where id = pg_temp.m(46);
update public.guard_movement_audit set changed_by = pg_temp.uid(2) where movement_id = pg_temp.m(46) and op = 'update';
select is(public._gm_cutover_untrusted_scan(), 1, 'D17 newly listed: the lone pending new_guard a person applied in the window');
select is((select array_agg(movement_id order by movement_id) from public.gm_untrusted_movements where movement_id = pg_temp.m(46)), array[pg_temp.m(46)],
  'D18 listed: the new_guard whose only change is the applied flag (a reviewer-approved pending new_guard is held, fail closed)');

-- ============================================================================================================
-- E. the full direct-DML denial matrix (real roles); each denial is 42501 with the row unchanged, and each is paired with a positive arm
-- ============================================================================================================
set local role authenticated;
select pg_temp.as_user(2);
select is(pg_temp.try($q$insert into public.guard_movement_reports (guard_id, detachment_id, movement_type, review_status, applied_to_status, prior_status, submitted_by, reviewer_id, effective_date)
  values ('e8e8e8e8-0000-4000-8000-000000000014', 'd8d8d8d8-0000-4000-8000-000000000001', 'on_sick_leave', 'acknowledged', true, 'on_duty', 'a8a8a8a8-0000-4000-8000-0000000000a2', 'a8a8a8a8-0000-4000-8000-0000000000a2', '2026-12-01')$q$),
  '42501', 'E1 a Deployment editor can no longer INSERT an applied movement directly');
select is(pg_temp.try($q$update public.guard_movement_reports set notes = 'pgtap direct edit' where id = 'b9b9b9b9-0000-4000-8000-000000000001'$q$), '42501', 'E2 a Deployment editor can no longer UPDATE notes directly');
select is(pg_temp.try($q$delete from public.guard_movement_reports where id = 'b9b9b9b9-0000-4000-8000-000000000001'$q$), '42501', 'E3 a Deployment editor can no longer DELETE directly');
select is(pg_temp.q($q$select count(*)::text from public.guard_movement_reports where id = 'b9b9b9b9-0000-4000-8000-000000000001'$q$), '1', 'E3b ... but still READS the row (SELECT kept, "gmv: read scoped")');
select pg_temp.as_user(1);
select is(pg_temp.try($q$delete from public.guard_movement_reports where id = 'b9b9b9b9-0000-4000-8000-000000000001'$q$), '42501', 'E4 a super admin can no longer DELETE directly (gm_delete_movement is the way)');
select is(pg_temp.q($q$select count(*)::text from public.guard_movement_reports where id = 'b9b9b9b9-0000-4000-8000-000000000001'$q$), '1', 'E4b ... and still reads it');
select pg_temp.as_user(5);
select is(pg_temp.try($q$insert into public.guard_movement_reports (guard_id, detachment_id, movement_type, review_status, applied_to_status, submitted_by, effective_date)
  values ('e8e8e8e8-0000-4000-8000-000000000001', 'd8d8d8d8-0000-4000-8000-000000000001', 'on_sick_leave', 'pending', false, 'a8a8a8a8-0000-4000-8000-0000000000a5', '2026-12-02')$q$),
  '42501', 'E5 a supervisor can no longer INSERT a pending report for a roster guard directly (gm_submit_movement is the way)');
select is(pg_temp.q($q$select count(*)::text from public.guard_movement_reports where id = 'b9b9b9b9-0000-4000-8000-000000000002'$q$), '1', 'E5b ... and still reads the report they filed');
select pg_temp.as_user(3);
select is(pg_temp.try($q$insert into public.guard_movement_reports (guard_id, detachment_id, movement_type, review_status, applied_to_status, submitted_by, reviewer_id, effective_date)
  values ('e8e8e8e8-0000-4000-8000-000000000015', 'd8d8d8d8-0000-4000-8000-000000000001', 'new_guard', 'acknowledged', true, 'a8a8a8a8-0000-4000-8000-0000000000a3', 'a8a8a8a8-0000-4000-8000-0000000000a3', '2026-12-10')$q$),
  '42501', 'E6 an HR editor can no longer INSERT the new_guard row directly (hr_create_employee_v2 writes it)');
select is(pg_temp.q($q$select count(*)::text from public.guard_movement_reports where id = 'b9b9b9b9-0000-4000-8000-000000000001'$q$), '1', 'E6b ... and still reads movements');
select pg_temp.as_user(4);
select is(pg_temp.try($q$insert into public.guard_movement_reports (guard_id, detachment_id, movement_type, review_status, applied_to_status, prior_status, submitted_by, reviewer_id, effective_date)
  values ('e8e8e8e8-0000-4000-8000-000000000016', 'd8d8d8d8-0000-4000-8000-000000000001', 'on_duty_borrowed', 'borrowed', true, 'on_duty', 'a8a8a8a8-0000-4000-8000-0000000000a4', 'a8a8a8a8-0000-4000-8000-0000000000a4', '2026-12-10')$q$),
  '42501', 'E7 a Manhour editor can no longer INSERT a loan directly (gm_file_relief_coverage writes it)');
select is(pg_temp.try($q$select public._gm_cutover_untrusted_scan()$q$), '42501', 'E8 a session role cannot call the owner-only cutover scan');
-- the guard_requests delete trigger locks the linked movement FOR SHARE as the SESSION: that needs UPDATE on the movement table, which the revoke removed.
-- catches: an admin who can no longer delete an approved request whose movement is not in force (permission denied instead of the guard's own answer)
select pg_temp.as_user(2);
select is(pg_temp.try($q$delete from public.guard_requests where id = 'f8f8f8f8-0000-4000-8000-000000000003'$q$), 'ok:1', 'E9 a Deployment editor deletes an approved request whose movement is not in force');
select is(pg_temp.try($q$delete from public.guard_requests where id = 'f8f8f8f8-0000-4000-8000-000000000004'$q$), '42501', 'E10 the same delete is refused (by the guard) while the movement is in force');
set local role anon;
select is(pg_temp.try($q$select count(*) from public.guard_movement_reports$q$), '42501', 'E11 anon cannot even SELECT');
select is(pg_temp.try($q$insert into public.guard_movement_reports (guard_id, detachment_id, movement_type, review_status, applied_to_status, effective_date)
  values ('e8e8e8e8-0000-4000-8000-000000000001', 'd8d8d8d8-0000-4000-8000-000000000001', 'on_sick_leave', 'pending', false, '2026-12-02')$q$), '42501', 'E12 anon cannot INSERT');
reset role;
-- every denied call left the rows as they were
select is(pg_temp.snap(pg_temp.m(1)), (select v from t_s where k = 'm1'), 'E13 the targeted movement is unchanged after every denied write');
select is(pg_temp.snap(pg_temp.m(2)), (select v from t_s where k = 'm2'), 'E14 the supervisor''s report is unchanged');
select is((select count(*) from public.guard_movement_reports where guard_id = any(array[pg_temp.g(14), pg_temp.g(15), pg_temp.g(16)])), 0::bigint, 'E15 no row was written by any denied insert');

select * from finish();
rollback;
