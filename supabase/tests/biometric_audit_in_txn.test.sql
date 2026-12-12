-- Proof for 20270124140100_biometric_audit_in_txn.sql, run by `supabase test db` (scripts/verify.mjs `db` step).
--
-- Under test: two AFTER UPDATE triggers write the biometrics review page's activity-log rows in the SAME transaction as the change
-- (biometric.publish_batch when a batch becomes 'published'; biometric.escalate_to_ias when a violation's ias_id goes from NULL to a case);
-- publish_biometric_batch / link_biometric_violation_ias are SERVICE-ROLE ONLY, check the actor's Manhour edit right and pass the actor, ip and user
-- agent to them; BEFORE guards refuse a direct 'published' flip / insert and a direct link / escalate; a BEFORE INSERT guard on audit_log drops the old
-- app's own row only when the trigger's row exists.
--
-- Named failures this catches:
--   * #3287 / #3290: the publish or the escalate link commits with no audit row (the row used to be written by the app afterwards);
--   * #3289: the row names someone other than the transaction's own actor, or a no-op / refused / repeat write adds a second row;
--   * a session role regains a way to write audit_log directly, to call the trigger functions, or to call the two functions (R2-B5: a caller choosing the
--     ip / user agent / actor of a row);
--   * R1-B2: a direct status flip skips the publish checks (Manhour edit, ready, resolve) yet still logs a publish;
--   * R1-B3: the row loses the request's ip / user agent the app's own row carried;
--   * R1-B1 / R2-B6: the old app writes a second (or wrongly credited) row, or its only row is dropped when the trigger wrote none;
--   * R2-B1: a read-only Manhour admin publishes or escalates, through the functions or a plain UPDATE;
--   * R2-B2: a NULL case id takes a violation out of the queue with no event;  R2-B3: a case filed for another violation is linked;
--   * R2-B4: a batch is inserted already 'published' by a session, with no check and no event;
--   * R3-B1: a violation is INSERTED already escalated / linked by a session;  R3-B2: a session redirects a case link to another case (the audit row then
--     names the old case) while the void cleanup (ias_id back to NULL) still works;  R3-B3: a voided case is linked;
--   * R3-B4: the old app's row for a re-escalation to a DIFFERENT case is dropped as a duplicate of the earlier case's row;
--   * R4-B1: a read-only Manhour admin detaches a live IAS case (ias_id back to NULL, status away from 'escalated', or a DELETE of the linked / escalated
--     row) through the table policy, which admits any admin-tier session; a Manhour editor and the verified service role (the IAS void cleanup) still may;
--   * R5-B1 / R5-B2 / R5-B3: the escalate retry's reset of a voided case detaches a case just unvoided, overwrites a non-escalated status ('exempt'), or matches
--     nothing yet lets the retry file a draft (reset_biometric_violation_voided_link refuses all three and returns the row count).
-- Executed as the REAL roles (`set local role` + request.jwt.claims). Synthetic fixtures only; everything rolls back.
begin;
create extension if not exists pgtap with schema extensions;
select plan(148);

-- ---- fixtures (as the privileged connection) -----------------------------------------------------------------------
insert into auth.users (id, email, aud, role) values
  ('b7b7b7b7-0000-4000-8000-0000000000a1', 'PgTap-Bio-Mgr@pgtap.invalid', 'authenticated', 'authenticated'),   -- a Manhour editor (super_admin)
  ('b7b7b7b7-0000-4000-8000-0000000000a2', 'pgtap-bio-guard@pgtap.invalid', 'authenticated', 'authenticated'),  -- a plain guard login
  ('b7b7b7b7-0000-4000-8000-0000000000a3', 'pgtap-bio-readonly@pgtap.invalid', 'authenticated', 'authenticated'), -- an admin whose classification is read-only on Manhour
  ('b7b7b7b7-0000-4000-8000-0000000000a4', 'pgtap-bio-classed@pgtap.invalid', 'authenticated', 'authenticated');  -- an admin whose classification may edit Manhour
update public.profiles set roles = array['super_admin', 'admin'], status = 'active' where id = 'b7b7b7b7-0000-4000-8000-0000000000a1';
update public.profiles set roles = array['guard'], status = 'active'                where id = 'b7b7b7b7-0000-4000-8000-0000000000a2';
delete from public.admin_section_restrictions where section_key = 'manhour';
insert into public.admin_section_restrictions (classification, section_key, restricted_action) values ('hr', 'manhour', 'write');
update public.profiles set roles = array['admin'], admin_classifications = array['hr'], status = 'active'      where id = 'b7b7b7b7-0000-4000-8000-0000000000a3';
update public.profiles set roles = array['admin'], admin_classifications = array['manhour'], status = 'active' where id = 'b7b7b7b7-0000-4000-8000-0000000000a4';

insert into public.clients (id, name, gapless_store_groups) values ('c7c7c7c7-0000-4000-8000-000000000001', 'pgTAP Bio Client', false);
insert into public.detachments (id, name, area, city, client_id, start_date, status, end_date)
  values ('d7d7d7d7-0000-4000-8000-000000000001', 'pgTAP Bio D1', 'NCR', 'Pgtap City', 'c7c7c7c7-0000-4000-8000-000000000001', '2025-01-01', 'operational', null);
insert into public.employees (id, employee_type, status, guard_code, position)
  values ('e7e7e7e7-0000-4000-8000-000000000001', 'guard', 'on_duty', 'PGT-BIO-1', 'Security Guard'),
         ('e7e7e7e7-0000-4000-8000-000000000002', 'guard', 'on_duty', 'PGT-BIO-2', 'Security Guard');   -- the OTHER guard (R7-B2)

-- batches 1, 2, 4, 5, 6, 7, 8, 9 are ready, batch 3 is still ingesting (a publish of it is refused)
insert into public.biometric_import_batches (id, detachment_id, uploaded_by, period_start, period_end, file_path, original_filename, status) values
  ('ba7ba7ba-0000-4000-8000-000000000001', 'd7d7d7d7-0000-4000-8000-000000000001', 'b7b7b7b7-0000-4000-8000-0000000000a1', '2026-11-01', '2026-11-15', 'pgtap/1.csv', '1.csv', 'ready'),
  ('ba7ba7ba-0000-4000-8000-000000000002', 'd7d7d7d7-0000-4000-8000-000000000001', 'b7b7b7b7-0000-4000-8000-0000000000a1', '2026-11-01', '2026-11-15', 'pgtap/2.csv', '2.csv', 'ready'),
  ('ba7ba7ba-0000-4000-8000-000000000003', 'd7d7d7d7-0000-4000-8000-000000000001', 'b7b7b7b7-0000-4000-8000-0000000000a1', '2026-11-01', '2026-11-15', 'pgtap/3.csv', '3.csv', 'ingesting'),
  ('ba7ba7ba-0000-4000-8000-000000000004', 'd7d7d7d7-0000-4000-8000-000000000001', 'b7b7b7b7-0000-4000-8000-0000000000a1', '2026-11-01', '2026-11-15', 'pgtap/4.csv', '4.csv', 'ready'),
  ('ba7ba7ba-0000-4000-8000-000000000005', 'd7d7d7d7-0000-4000-8000-000000000001', 'b7b7b7b7-0000-4000-8000-0000000000a1', '2026-11-01', '2026-11-15', 'pgtap/5.csv', '5.csv', 'ready'),  -- batch 5: its publish trigger run under a non-UUID sub
  ('ba7ba7ba-0000-4000-8000-000000000006', 'd7d7d7d7-0000-4000-8000-000000000001', 'b7b7b7b7-0000-4000-8000-0000000000a1', '2026-11-01', '2026-11-15', 'pgtap/6.csv', '6.csv', 'ready'),  -- batch 6: published with a request ip + a long user agent
  ('ba7ba7ba-0000-4000-8000-000000000007', 'd7d7d7d7-0000-4000-8000-000000000001', 'b7b7b7b7-0000-4000-8000-0000000000a1', '2026-11-01', '2026-11-15', 'pgtap/7.csv', '7.csv', 'ready'),  -- batch 7: published with a malformed ip
  ('ba7ba7ba-0000-4000-8000-000000000008', 'd7d7d7d7-0000-4000-8000-000000000001', 'b7b7b7b7-0000-4000-8000-0000000000a1', '2026-11-01', '2026-11-15', 'pgtap/8.csv', '8.csv', 'ready'),  -- batch 8: refused for a read-only actor, a bad context, no actor
  ('ba7ba7ba-0000-4000-8000-000000000009', 'd7d7d7d7-0000-4000-8000-000000000001', 'b7b7b7b7-0000-4000-8000-0000000000a1', '2026-11-01', '2026-11-15', 'pgtap/9.csv', '9.csv', 'ready');  -- batch 9: published by a non-super admin whose classification may edit

-- violations outside every batch period (a publish resolves the pending ones of its period, which is not under test here)
insert into public.biometric_violations (id, import_batch_id, detachment_id, guard_id, work_date, shift, violation_type) values
  ('bb7bb7bb-0000-4000-8000-000000000001', 'ba7ba7ba-0000-4000-8000-000000000001', 'd7d7d7d7-0000-4000-8000-000000000001', 'e7e7e7e7-0000-4000-8000-000000000001', '2026-12-01', 'DS', 'no_time_in'),
  ('bb7bb7bb-0000-4000-8000-000000000002', 'ba7ba7ba-0000-4000-8000-000000000001', 'd7d7d7d7-0000-4000-8000-000000000001', 'e7e7e7e7-0000-4000-8000-000000000001', '2026-12-02', 'DS', 'no_time_in'),
  ('bb7bb7bb-0000-4000-8000-000000000003', 'ba7ba7ba-0000-4000-8000-000000000001', 'd7d7d7d7-0000-4000-8000-000000000001', 'e7e7e7e7-0000-4000-8000-000000000001', '2026-12-03', 'DS', 'no_time_in'),
  ('bb7bb7bb-0000-4000-8000-000000000004', 'ba7ba7ba-0000-4000-8000-000000000001', 'd7d7d7d7-0000-4000-8000-000000000001', 'e7e7e7e7-0000-4000-8000-000000000001', '2026-12-04', 'DS', 'no_time_in'),
  ('bb7bb7bb-0000-4000-8000-000000000005', 'ba7ba7ba-0000-4000-8000-000000000001', 'd7d7d7d7-0000-4000-8000-000000000001', 'e7e7e7e7-0000-4000-8000-000000000001', '2026-12-05', 'DS', 'no_time_in'),
  ('bb7bb7bb-0000-4000-8000-000000000006', 'ba7ba7ba-0000-4000-8000-000000000001', 'd7d7d7d7-0000-4000-8000-000000000001', 'e7e7e7e7-0000-4000-8000-000000000001', '2026-12-06', 'DS', 'no_time_in'),
  -- 7 to 10: escalated through the link function in section 3c (R4-B1: the rows a detach is tried on)
  ('bb7bb7bb-0000-4000-8000-000000000007', 'ba7ba7ba-0000-4000-8000-000000000001', 'd7d7d7d7-0000-4000-8000-000000000001', 'e7e7e7e7-0000-4000-8000-000000000001', '2026-12-07', 'DS', 'no_time_in'),
  ('bb7bb7bb-0000-4000-8000-000000000008', 'ba7ba7ba-0000-4000-8000-000000000001', 'd7d7d7d7-0000-4000-8000-000000000001', 'e7e7e7e7-0000-4000-8000-000000000001', '2026-12-08', 'DS', 'no_time_in'),
  ('bb7bb7bb-0000-4000-8000-000000000009', 'ba7ba7ba-0000-4000-8000-000000000001', 'd7d7d7d7-0000-4000-8000-000000000001', 'e7e7e7e7-0000-4000-8000-000000000001', '2026-12-09', 'DS', 'no_time_in'),
  ('bb7bb7bb-0000-4000-8000-00000000000a', 'ba7ba7ba-0000-4000-8000-000000000001', 'd7d7d7d7-0000-4000-8000-000000000001', 'e7e7e7e7-0000-4000-8000-000000000001', '2026-12-10', 'DS', 'no_time_in'),
  -- 32 and 33 (guard 1): 32's only case names the OTHER guard, 33's case names the same guard (R7-B2)
  ('bb7bb7bb-0000-4000-8000-000000000020', 'ba7ba7ba-0000-4000-8000-000000000001', 'd7d7d7d7-0000-4000-8000-000000000001', 'e7e7e7e7-0000-4000-8000-000000000001', '2026-12-20', 'DS', 'no_time_in'),
  ('bb7bb7bb-0000-4000-8000-000000000021', 'ba7ba7ba-0000-4000-8000-000000000001', 'd7d7d7d7-0000-4000-8000-000000000001', 'e7e7e7e7-0000-4000-8000-000000000001', '2026-12-21', 'DS', 'no_time_in');
-- IAS cases, each filed for ONE violation (source_type / source_id: what createIASFromBioViolation files)
insert into public.ias_records (id, guard_id, detachment_id, filed_by, blotter_case_no, source_type, source_id) values
  ('1a71a71a-0000-4000-8000-000000000001', 'e7e7e7e7-0000-4000-8000-000000000001', 'd7d7d7d7-0000-4000-8000-000000000001', 'b7b7b7b7-0000-4000-8000-0000000000a1', 'PGT-BIO-2026-0001', 'biometric_violation', 'bb7bb7bb-0000-4000-8000-000000000001'),
  ('1a71a71a-0000-4000-8000-000000000002', 'e7e7e7e7-0000-4000-8000-000000000001', 'd7d7d7d7-0000-4000-8000-000000000001', 'b7b7b7b7-0000-4000-8000-0000000000a1', 'PGT-BIO-2026-0002', 'biometric_violation', 'bb7bb7bb-0000-4000-8000-000000000004'),
  ('1a71a71a-0000-4000-8000-000000000003', 'e7e7e7e7-0000-4000-8000-000000000001', 'd7d7d7d7-0000-4000-8000-000000000001', 'b7b7b7b7-0000-4000-8000-0000000000a1', 'PGT-BIO-2026-0003', 'biometric_violation', 'bb7bb7bb-0000-4000-8000-000000000002'),
  ('1a71a71a-0000-4000-8000-000000000005', 'e7e7e7e7-0000-4000-8000-000000000001', 'd7d7d7d7-0000-4000-8000-000000000001', 'b7b7b7b7-0000-4000-8000-0000000000a1', 'PGT-BIO-2026-0005', 'biometric_violation', 'bb7bb7bb-0000-4000-8000-000000000005');
insert into public.ias_records (id, guard_id, detachment_id, filed_by, blotter_case_no, source_type, source_id) values
  ('1a71a71a-0000-4000-8000-000000000007', 'e7e7e7e7-0000-4000-8000-000000000001', 'd7d7d7d7-0000-4000-8000-000000000001', 'b7b7b7b7-0000-4000-8000-0000000000a1', 'PGT-BIO-2026-0007', 'biometric_violation', 'bb7bb7bb-0000-4000-8000-000000000007'),
  ('1a71a71a-0000-4000-8000-000000000008', 'e7e7e7e7-0000-4000-8000-000000000001', 'd7d7d7d7-0000-4000-8000-000000000001', 'b7b7b7b7-0000-4000-8000-0000000000a1', 'PGT-BIO-2026-0008', 'biometric_violation', 'bb7bb7bb-0000-4000-8000-000000000008'),
  ('1a71a71a-0000-4000-8000-000000000009', 'e7e7e7e7-0000-4000-8000-000000000001', 'd7d7d7d7-0000-4000-8000-000000000001', 'b7b7b7b7-0000-4000-8000-0000000000a1', 'PGT-BIO-2026-0009', 'biometric_violation', 'bb7bb7bb-0000-4000-8000-000000000009'),
  ('1a71a71a-0000-4000-8000-00000000000a', 'e7e7e7e7-0000-4000-8000-000000000001', 'd7d7d7d7-0000-4000-8000-000000000001', 'b7b7b7b7-0000-4000-8000-0000000000a1', 'PGT-BIO-2026-0010', 'biometric_violation', 'bb7bb7bb-0000-4000-8000-00000000000a');
-- R7-B2: case 32 is filed for violation 32 (source) but names the OTHER guard (an admin-tier session can insert any guard_id); case 33 names violation 33's own guard
insert into public.ias_records (id, guard_id, detachment_id, filed_by, blotter_case_no, source_type, source_id) values
  ('1a71a71a-0000-4000-8000-000000000020', 'e7e7e7e7-0000-4000-8000-000000000002', 'd7d7d7d7-0000-4000-8000-000000000001', 'b7b7b7b7-0000-4000-8000-0000000000a1', 'PGT-BIO-2026-0032', 'biometric_violation', 'bb7bb7bb-0000-4000-8000-000000000020'),
  ('1a71a71a-0000-4000-8000-000000000021', 'e7e7e7e7-0000-4000-8000-000000000001', 'd7d7d7d7-0000-4000-8000-000000000001', 'b7b7b7b7-0000-4000-8000-0000000000a1', 'PGT-BIO-2026-0033', 'biometric_violation', 'bb7bb7bb-0000-4000-8000-000000000021');
-- case 6: filed for violation 6, then voided (R3-B3)
insert into public.ias_records (id, guard_id, detachment_id, filed_by, blotter_case_no, source_type, source_id, voided_at, voided_by, void_reason) values
  ('1a71a71a-0000-4000-8000-000000000006', 'e7e7e7e7-0000-4000-8000-000000000001', 'd7d7d7d7-0000-4000-8000-000000000001', 'b7b7b7b7-0000-4000-8000-0000000000a1', 'PGT-BIO-2026-0006', 'biometric_violation', 'bb7bb7bb-0000-4000-8000-000000000006',
   now(), 'b7b7b7b7-0000-4000-8000-0000000000a1', 'pgtap void');

-- ---- helpers ---------------------------------------------------------------------------------------------------------
-- One statement as the named actor (a user id, 'service' or 'service-bad-sub'), in its own sub-transaction: 'ok:<rows>' or '<sqlstate>:<message>'.
create function pg_temp.attempt(actor text, stmt text) returns text language plpgsql as $f$
declare n bigint;
begin
  if actor = 'service' then
    set local role service_role;
    perform set_config('request.jwt.claims', '{"role":"service_role"}', true);
  elsif actor = 'service-bad-sub' then
    set local role service_role;
    perform set_config('request.jwt.claims', '{"role":"service_role","sub":"not-a-uuid"}', true);
  else
    set local role authenticated;
    perform set_config('request.jwt.claims', json_build_object('sub', actor, 'role', 'authenticated')::text, true);
  end if;
  begin
    execute stmt;
    get diagnostics n = row_count;
    reset role;
    return 'ok:' || n;
  exception when others then
    reset role;
    return sqlstate || ':' || sqlerrm;
  end;
end $f$;
-- audit rows of one action for one resource (read as the privileged connection)
create function pg_temp.n(p_action text, p_id text) returns int language sql as $f$
  select count(*)::int from public.audit_log where action = p_action and resource_id = p_id
$f$;
-- ids as text, and the statements the server actions send: p_audit = { actor_email, actor_role, ip, user_agent }
create function pg_temp.a(n int) returns text language sql as $f$ select 'b7b7b7b7-0000-4000-8000-0000000000a' || n $f$;
create function pg_temp.b(n int) returns text language sql as $f$ select 'ba7ba7ba-0000-4000-8000-00000000000' || n $f$;
create function pg_temp.v(n int) returns text language sql as $f$ select 'bb7bb7bb-0000-4000-8000-' || lpad(to_hex(n), 12, '0') $f$;
create function pg_temp.c(n int) returns text language sql as $f$ select '1a71a71a-0000-4000-8000-' || lpad(to_hex(n), 12, '0') $f$;
create function pg_temp.ctx(p_ip text, p_ua text, p_role text default 'super_admin') returns text language sql as $f$
  select json_build_object('actor_email', 'ignored@pgtap.invalid', 'actor_role', p_role, 'ip', p_ip, 'user_agent', p_ua)::text
$f$;
create function pg_temp.pub(b text, actor text, ctx text default null) returns text language sql as $f$
  select format('select public.publish_biometric_batch(%L, %L, %L::jsonb)', b, actor, coalesce(ctx, pg_temp.ctx(null, null)))
$f$;
create function pg_temp.lnk(v text, c text, actor text, ctx text default null) returns text language sql as $f$
  select format('select public.link_biometric_violation_ias(%L, %L, %L, %L::jsonb)', v, c, actor, coalesce(ctx, pg_temp.ctx(null, null)))
$f$;
-- a stored audit row as 'actor|role|email|ip|ua'
create function pg_temp.row(p_action text, p_id text) returns text language sql as $f$
  select concat_ws('|', coalesce(a.actor_id::text, '-'), a.actor_role, coalesce(a.actor_email, '-'), coalesce(a.ip, '-'), coalesce(a.user_agent, '-'))
    from public.audit_log a where a.action = p_action and a.resource_id = p_id
$f$;

-- ===== 1. the trigger functions are closed to every session role ==========================================================
select ok(not has_function_privilege('authenticated', 'public.biometric_audit_publish()', 'EXECUTE')
          and not has_function_privilege('anon', 'public.biometric_audit_publish()', 'EXECUTE'),
          'DENY: authenticated and anon cannot EXECUTE biometric_audit_publish()');
select ok(not has_function_privilege('authenticated', 'public.biometric_audit_escalate()', 'EXECUTE')
          and not has_function_privilege('anon', 'public.biometric_audit_escalate()', 'EXECUTE'),
          'DENY: authenticated and anon cannot EXECUTE biometric_audit_escalate()');
select alike(pg_temp.attempt(pg_temp.a(1),
              $$insert into public.audit_log (actor_role, action, metadata) values ('super_admin', 'biometric.publish_batch', '{}')$$),
            '42501:%', 'DENY: a signed-in manager cannot write audit_log directly (the triggers are the only writer)');
select alike(pg_temp.attempt(pg_temp.a(1), $$select public.biometric_audit_publish()$$),
            '42501:%', 'DENY: a signed-in manager cannot call the publish trigger function');

-- ===== 1b. R2-B5: the two functions (and the explicit-actor helper) are closed to every session role ==================================
select ok(not has_function_privilege('anon', 'public.publish_biometric_batch(uuid, uuid, jsonb)', 'EXECUTE')
          and not has_function_privilege('authenticated', 'public.publish_biometric_batch(uuid, uuid, jsonb)', 'EXECUTE')
          and has_function_privilege('service_role', 'public.publish_biometric_batch(uuid, uuid, jsonb)', 'EXECUTE'),
          'DENY: publish_biometric_batch is service_role only (no anon, no authenticated)');
select ok(not has_function_privilege('anon', 'public.link_biometric_violation_ias(uuid, uuid, uuid, jsonb)', 'EXECUTE')
          and not has_function_privilege('authenticated', 'public.link_biometric_violation_ias(uuid, uuid, uuid, jsonb)', 'EXECUTE')
          and has_function_privilege('service_role', 'public.link_biometric_violation_ias(uuid, uuid, uuid, jsonb)', 'EXECUTE'),
          'DENY: link_biometric_violation_ias is service_role only (no anon, no authenticated)');
select ok(not has_function_privilege('anon', 'public.can_edit_admin_section_for(uuid, text)', 'EXECUTE')
          and not has_function_privilege('authenticated', 'public.can_edit_admin_section_for(uuid, text)', 'EXECUTE')
          and has_function_privilege('service_role', 'public.can_edit_admin_section_for(uuid, text)', 'EXECUTE'),
          'DENY: can_edit_admin_section_for is service_role only');
select ok((select count(*) = 1 from pg_proc p where p.pronamespace = 'public'::regnamespace and p.proname = 'publish_biometric_batch')
          and (select count(*) = 1 from pg_proc p where p.pronamespace = 'public'::regnamespace and p.proname = 'link_biometric_violation_ias'),
          'exactly one overload of each function is left (no old p_ip / p_user_agent version a caller could still reach)');
-- a signed-in Manhour EDITOR (super_admin) still cannot call either: the ip, user agent and actor of a row are not theirs to choose
select alike(pg_temp.attempt(pg_temp.a(1), pg_temp.pub(pg_temp.b(1), pg_temp.a(1), pg_temp.ctx('203.0.113.77', 'forged/1.0'))),
            '42501:%', 'DENY: a signed-in Manhour editor cannot EXECUTE publish_biometric_batch');
select alike(pg_temp.attempt(pg_temp.a(1), pg_temp.lnk(pg_temp.v(5), pg_temp.c(5), pg_temp.a(1), pg_temp.ctx('203.0.113.77', 'forged/1.0'))),
            '42501:%', 'DENY: a signed-in Manhour editor cannot EXECUTE link_biometric_violation_ias');
select is(pg_temp.n('biometric.publish_batch', pg_temp.b(1)) + pg_temp.n('biometric.escalate_to_ias', pg_temp.v(5)), 0, 'DENY: neither refused call wrote a row (nothing forged)');

-- ===== 1c. R2-B1: can_edit_admin_section_for is can_edit_admin_section for an explicit actor ==========================================
select is(public.can_edit_admin_section_for(pg_temp.a(1)::uuid, 'manhour'), true, 'a super_admin may edit Manhour');
select is(public.can_edit_admin_section_for(pg_temp.a(4)::uuid, 'manhour'), true, 'an admin whose classification has no write restriction on Manhour may edit it');
select is(public.can_edit_admin_section_for(pg_temp.a(3)::uuid, 'manhour'), false, 'DENY: an admin whose only classification is write-restricted on Manhour may not');
select is(public.can_edit_admin_section_for(pg_temp.a(2)::uuid, 'manhour') or public.can_edit_admin_section_for(null, 'manhour') or public.can_edit_admin_section_for(pg_temp.a(1)::uuid, null), false,
          'DENY: a guard, a NULL actor and a NULL key may not');

-- ===== 2. publish (#3287, #3289), through the service role with a Manhour-EDIT actor ====================================================
select is(pg_temp.attempt('service', pg_temp.pub(pg_temp.b(1), pg_temp.a(1), pg_temp.ctx('203.0.113.9', 'pgtap-agent/1.0'))),
          'ok:1', 'ALLOW: the service role publishes a ready batch for a Manhour editor');
select is(pg_temp.n('biometric.publish_batch', pg_temp.b(1)), 1,
          'ALLOW: exactly one biometric.publish_batch row committed with the publish');
select is(pg_temp.row('biometric.publish_batch', pg_temp.b(1)),
          'b7b7b7b7-0000-4000-8000-0000000000a1|super_admin|pgtap-bio-mgr@pgtap.invalid|203.0.113.9|pgtap-agent/1.0',
          'the row names p_actor (id, role and lower-cased email read from its profile, not from p_audit) with the server-read ip and user agent');
select is((select row(a.resource_type, a.metadata)::text from public.audit_log a where a.action = 'biometric.publish_batch' and a.resource_id = pg_temp.b(1)),
          row('biometric_import_batch'::text, '{}'::jsonb)::text, 'the app''s resource type and empty metadata');
select is((select current_setting('ew.actor', true) || '/' || current_setting('ew.biometric_publish', true) || '/' || current_setting('ew.audit_ip', true)), '//',
          'the function cleared its transaction-local settings after the write');

-- a second publish of the same batch is refused (P0001) and adds no row: the loser of a race logs nothing (#3289)
select alike(pg_temp.attempt('service', pg_temp.pub(pg_temp.b(1), pg_temp.a(1))), 'P0001:%', 'a repeat publish is refused');
select is(pg_temp.n('biometric.publish_batch', pg_temp.b(1)), 1, 'DENY: the refused repeat publish wrote no second row');
-- a batch that is not ready is refused and writes nothing
select alike(pg_temp.attempt('service', pg_temp.pub(pg_temp.b(3), pg_temp.a(1))), 'P0001:%', 'publishing an ingesting batch is refused');
select is(pg_temp.n('biometric.publish_batch', pg_temp.b(3)), 0, 'DENY: the refused publish of an ingesting batch wrote no row');
-- a plain guard login as p_actor cannot publish (the function's own permission check) and writes nothing
select alike(pg_temp.attempt('service', pg_temp.pub(pg_temp.b(2), pg_temp.a(2))), '42501:%', 'DENY: a guard login as the actor cannot publish');
select is(pg_temp.n('biometric.publish_batch', pg_temp.b(2)), 0, 'DENY: the guard''s refused publish wrote no row');
-- R2-B1: an admin whose Manhour classification is read-only is refused, as are a NULL actor, and nothing changes
select alike(pg_temp.attempt('service', pg_temp.pub(pg_temp.b(8), pg_temp.a(3))), '42501:%', 'R2-B1 DENY: a read-only Manhour admin as the actor cannot publish');
select alike(pg_temp.attempt('service', pg_temp.pub(pg_temp.b(8), null)), '42501:%', 'DENY: a NULL actor cannot publish');
select is((select status from public.biometric_import_batches where id = pg_temp.b(8)::uuid) || '/' || pg_temp.n('biometric.publish_batch', pg_temp.b(8)), 'ready/0',
          'DENY: the refused calls left the batch ready and wrote no row');
-- a failed session read in the app arrives as an anonymous / system role, or no object: refused before any write
select alike(pg_temp.attempt('service', pg_temp.pub(pg_temp.b(8), pg_temp.a(1), pg_temp.ctx('203.0.113.9', 'x', 'anonymous'))), 'P0001:%', 'DENY: an anonymous audit role is refused');
select alike(pg_temp.attempt('service', pg_temp.pub(pg_temp.b(8), pg_temp.a(1), 'null')), 'P0001:%', 'DENY: a non-object audit context is refused');
select is((select status from public.biometric_import_batches where id = pg_temp.b(8)::uuid), 'ready', 'DENY: ... and the batch is still ready');
-- a Manhour editor that is not a super_admin (an admin whose classification may edit) publishes too
select is(pg_temp.attempt('service', pg_temp.pub(pg_temp.b(9), pg_temp.a(4), pg_temp.ctx(null, null, 'admin'))), 'ok:1', 'ALLOW: an admin whose classification may edit Manhour publishes');
select is(pg_temp.row('biometric.publish_batch', pg_temp.b(9)), 'b7b7b7b7-0000-4000-8000-0000000000a4|admin|pgtap-bio-classed@pgtap.invalid|-|-', 'its row names it with role admin and no ip / user agent');
-- updates that do not make the transition write nothing: status already published, or another column only
select is(pg_temp.attempt('service', $$update public.biometric_import_batches set status = 'published' where id = 'ba7ba7ba-0000-4000-8000-000000000001'$$), 'ok:1',
          'a status UPDATE of an already published batch runs');
select is(pg_temp.attempt('service', $$update public.biometric_import_batches set row_count = 5 where id = 'ba7ba7ba-0000-4000-8000-000000000002'$$), 'ok:1',
          'a non-status UPDATE of a ready batch runs');
select is(pg_temp.n('biometric.publish_batch', pg_temp.b(1)) + pg_temp.n('biometric.publish_batch', pg_temp.b(2)), 1,
          'DENY: neither update wrote a publish row (still the one from the real publish)');
-- R1-B2: a status flip to 'published' that does not come from publish_biometric_batch is refused, for the service role and for an admin-tier
-- session alike: it would skip the Manhour-edit, ready and resolve steps yet log a publish. Nothing is written.
select alike(pg_temp.attempt('service', $$update public.biometric_import_batches set status = 'published' where id = 'ba7ba7ba-0000-4000-8000-000000000004'$$),
            '42501:%', 'DENY: the service role cannot flip a batch to published directly');
select alike(pg_temp.attempt(pg_temp.a(1), $$update public.biometric_import_batches set status = 'published' where id = 'ba7ba7ba-0000-4000-8000-000000000004'$$),
            '42501:%', 'DENY: an admin-tier session cannot flip a ready batch to published directly (the table policy alone would let it)');
select is((select status from public.biometric_import_batches where id = pg_temp.b(4)::uuid) || '/' || pg_temp.n('biometric.publish_batch', pg_temp.b(4)),
          'ready/0', 'DENY: the refused flips left the batch ready and wrote no publish row');
select alike(pg_temp.attempt('service', $$update public.biometric_import_batches set status = 'published' where id = 'ba7ba7ba-0000-4000-8000-000000000003'$$),
            '42501:%', 'DENY: nor can a batch still ingesting be flipped');
select is(pg_temp.attempt('service', $$update public.biometric_import_batches set status = 'failed' where id = 'ba7ba7ba-0000-4000-8000-000000000003'$$), 'ok:1',
          'ALLOW: the other status writes (failed) are untouched by the guard');

-- ===== 2b. R2-B4: a batch cannot be INSERTED as published by a session ===========================================================================
-- Catches: an admin-tier session without Manhour edit inserting a published batch (visible as published, no check, no period resolution, no publish event).
select alike(pg_temp.attempt(pg_temp.a(1), $$insert into public.biometric_import_batches (id, detachment_id, uploaded_by, period_start, period_end, file_path, original_filename, status)
                 values ('ba7ba7ba-0000-4000-8000-0000000000b1', 'd7d7d7d7-0000-4000-8000-000000000001', 'b7b7b7b7-0000-4000-8000-0000000000a1', '2026-11-01', '2026-11-15', 'pgtap/b1.csv', 'b1.csv', 'published')$$),
            '42501:A batch is published only through the Publish action.', 'DENY: an admin-tier session cannot insert a batch as published');
select alike(pg_temp.attempt(pg_temp.a(3), $$insert into public.biometric_import_batches (id, detachment_id, uploaded_by, period_start, period_end, file_path, original_filename, status)
                 values ('ba7ba7ba-0000-4000-8000-0000000000b1', 'd7d7d7d7-0000-4000-8000-000000000001', 'b7b7b7b7-0000-4000-8000-0000000000a3', '2026-11-01', '2026-11-15', 'pgtap/b1.csv', 'b1.csv', 'published')$$),
            '42501:%', 'DENY: nor can a read-only Manhour admin');
select is(pg_temp.attempt(pg_temp.a(1), $$insert into public.biometric_import_batches (id, detachment_id, uploaded_by, period_start, period_end, file_path, original_filename, status)
                 values ('ba7ba7ba-0000-4000-8000-0000000000b2', 'd7d7d7d7-0000-4000-8000-000000000001', 'b7b7b7b7-0000-4000-8000-0000000000a1', '2026-11-01', '2026-11-15', 'pgtap/b2.csv', 'b2.csv', 'ready')$$),
          'ok:1', 'ALLOW: an admin-tier session inserts a batch as ready (the upload flow)');
select is(pg_temp.attempt('service', $$insert into public.biometric_import_batches (id, detachment_id, uploaded_by, period_start, period_end, file_path, original_filename, status)
                 values ('ba7ba7ba-0000-4000-8000-0000000000b3', 'd7d7d7d7-0000-4000-8000-000000000001', 'b7b7b7b7-0000-4000-8000-0000000000a1', '2026-11-01', '2026-11-15', 'pgtap/b3.csv', 'b3.csv', 'published')$$),
          'ok:1', 'ALLOW: the verified service role inserts a published batch (the guide-world seeder''s fixtures)');
select is((select count(*)::int from public.biometric_import_batches where id in ('ba7ba7ba-0000-4000-8000-0000000000b1', 'ba7ba7ba-0000-4000-8000-0000000000b3') and status = 'published'), 1,
          'only the service role''s published batch exists');
-- a session whose claims merely SAY service_role (the effective role is authenticated) is not the service role
select alike(pg_temp.attempt(pg_temp.a(1), $q$do $d$ begin perform set_config('request.jwt.claims', '{"role":"service_role"}', true);
                 insert into public.biometric_import_batches (id, detachment_id, uploaded_by, period_start, period_end, file_path, original_filename, status)
                 values ('ba7ba7ba-0000-4000-8000-0000000000b4', 'd7d7d7d7-0000-4000-8000-000000000001', 'b7b7b7b7-0000-4000-8000-0000000000a1', '2026-11-01', '2026-11-15', 'pgtap/b4.csv', 'b4.csv', 'published'); end $d$$q$),
            '42501:%', 'DENY: forged service_role claims on an authenticated session do not open the insert');

-- ===== 3. escalate (#3290), through the service role =========================================================================================
select is(pg_temp.attempt('service', pg_temp.lnk(pg_temp.v(1), pg_temp.c(1), pg_temp.a(1), pg_temp.ctx('2001:db8::7', 'pgtap-agent/2.0'))),
          'ok:1', 'a Manhour editor''s link of a pending violation to ITS case changes one row');
select is(pg_temp.n('biometric.escalate_to_ias', pg_temp.v(1)), 1, 'ALLOW: exactly one escalate row committed with the link');
select is(pg_temp.row('biometric.escalate_to_ias', pg_temp.v(1)), 'b7b7b7b7-0000-4000-8000-0000000000a1|super_admin|pgtap-bio-mgr@pgtap.invalid|2001:db8::7|pgtap-agent/2.0',
          'the row carries p_actor, its role and email, the server-read ip and user agent');
select is((select row(a.resource_type, a.metadata)::text from public.audit_log a where a.action = 'biometric.escalate_to_ias' and a.resource_id = pg_temp.v(1)),
          row('biometric_violation'::text, '{"ias_id": "1a71a71a-0000-4000-8000-000000000001", "blotter_case_no": "PGT-BIO-2026-0001"}'::jsonb)::text,
          'the case id and its blotter number are the metadata');
select is((select row(v.status, v.resolved_action, v.reviewer_id)::text from public.biometric_violations v where v.id = pg_temp.v(1)::uuid),
          row('escalated'::text, 'escalate_to_ias'::text, 'b7b7b7b7-0000-4000-8000-0000000000a1'::uuid)::text, 'the link also set the review fields (reviewer = p_actor)');
-- no second row for: the link matching nothing, another column only (a change between two cases is refused below, R3-B2)
select is(pg_temp.attempt('service', pg_temp.lnk(pg_temp.v(1), pg_temp.c(1), pg_temp.a(1))), 'ok:1', 'a second link of the same violation runs (it matches nothing)');
select is((select public.link_biometric_violation_ias(pg_temp.v(1)::uuid, pg_temp.c(1)::uuid, pg_temp.a(1)::uuid, pg_temp.ctx(null, null)::jsonb)), 0,
          'DENY: a second link of the same violation changes 0 rows');
-- R3-B2: redirecting an escalated violation to ANOTHER case would leave the audit row naming the old case while the violation (and a retried escalation) uses the new one
select alike(pg_temp.attempt(pg_temp.a(1), $$update public.biometric_violations set ias_id = '1a71a71a-0000-4000-8000-000000000002' where id = 'bb7bb7bb-0000-4000-8000-000000000001'$$),
            '42501:A violation is escalated only through the Escalate action.', 'R3-B2 DENY: a session cannot change a violation''s case from one case to another');
select is((select v.ias_id::text from public.biometric_violations v where v.id = pg_temp.v(1)::uuid), pg_temp.c(1), 'DENY: ... and the violation still points at its first case');
select is(pg_temp.attempt(pg_temp.a(1), $$update public.biometric_violations set reviewer_notes = 'pgtap note' where id = 'bb7bb7bb-0000-4000-8000-000000000003'$$),
          'ok:1', 'ALLOW: another column of a violation with no case is changed by a session (the guard leaves ordinary review writes alone)');
select is(pg_temp.attempt(pg_temp.a(1), $$update public.biometric_violations set status = 'acknowledged' where id = 'bb7bb7bb-0000-4000-8000-000000000003'$$),
          'ok:1', 'ALLOW: ... and so is a status that is not escalated');
select is(pg_temp.n('biometric.escalate_to_ias', pg_temp.v(1)) + pg_temp.n('biometric.escalate_to_ias', pg_temp.v(3)), 1,
          'DENY: none of those writes added an escalate row');

-- R2-B1: a read-only Manhour admin cannot link (function) and nobody can link or escalate with a plain UPDATE (the table policy would allow any admin-tier session)
select alike(pg_temp.attempt('service', pg_temp.lnk(pg_temp.v(5), pg_temp.c(5), pg_temp.a(3))), '42501:%', 'R2-B1 DENY: a read-only Manhour admin as the actor cannot link');
select alike(pg_temp.attempt('service', pg_temp.lnk(pg_temp.v(5), pg_temp.c(5), pg_temp.a(2))), '42501:%', 'DENY: a guard as the actor cannot link');
select alike(pg_temp.attempt('service', pg_temp.lnk(pg_temp.v(5), pg_temp.c(5), null)), '42501:%', 'DENY: a NULL actor cannot link');
select alike(pg_temp.attempt(pg_temp.a(3), $$update public.biometric_violations set ias_id = '1a71a71a-0000-4000-8000-000000000005', status = 'escalated', resolved_action = 'escalate_to_ias' where id = 'bb7bb7bb-0000-4000-8000-000000000005'$$),
            '42501:A violation is escalated only through the Escalate action.', 'R2-B1 DENY: a read-only Manhour admin cannot link and escalate with a direct UPDATE');
select alike(pg_temp.attempt(pg_temp.a(1), $$update public.biometric_violations set ias_id = '1a71a71a-0000-4000-8000-000000000005' where id = 'bb7bb7bb-0000-4000-8000-000000000005'$$),
            '42501:%', 'DENY: not even a Manhour editor links with a direct UPDATE (the function is the one path, with the audit row)');
select alike(pg_temp.attempt(pg_temp.a(1), $$update public.biometric_violations set status = 'escalated' where id = 'bb7bb7bb-0000-4000-8000-000000000005'$$),
            '42501:%', 'R2-B2 DENY: a direct UPDATE to status escalated (no case, no event, out of the queue) is refused');
select alike(pg_temp.attempt('service', $$update public.biometric_violations set status = 'escalated' where id = 'bb7bb7bb-0000-4000-8000-000000000005'$$),
            '42501:%', 'DENY: the service role cannot escalate directly either');
select is((select v.status || '/' || coalesce(v.ias_id::text, '-') from public.biometric_violations v where v.id = pg_temp.v(5)::uuid), 'pending/-', 'DENY: the refused attempts left the violation pending and unlinked');
-- R2-B2: a NULL case id is refused before the row changes
select alike(pg_temp.attempt('service', pg_temp.lnk(pg_temp.v(5), null, pg_temp.a(1))), 'P0001:%', 'R2-B2 DENY: a NULL case id is refused');
-- R2-B3: a case filed for ANOTHER violation (c1 was filed for v1), and a case that does not exist, are refused
select alike(pg_temp.attempt('service', pg_temp.lnk(pg_temp.v(5), pg_temp.c(1), pg_temp.a(1))), 'P0001:%', 'R2-B3 DENY: a case filed for another violation is not linked');
select alike(pg_temp.attempt('service', pg_temp.lnk(pg_temp.v(5), '1a71a71a-0000-4000-8000-0000000000ff', pg_temp.a(1))), 'P0001:%', 'DENY: a case that does not exist is not linked');
select is((select v.status || '/' || coalesce(v.ias_id::text, '-') from public.biometric_violations v where v.id = pg_temp.v(5)::uuid) || '/' || pg_temp.n('biometric.escalate_to_ias', pg_temp.v(5)), 'pending/-/0',
          'DENY: ... and the violation is still pending, unlinked, with no row');
-- R3-B3: a voided case is refused (a void that committed between the draft and the link would otherwise leave the violation escalated to a closed case)
select alike(pg_temp.attempt('service', pg_temp.lnk(pg_temp.v(6), pg_temp.c(6), pg_temp.a(1))), 'P0001:%', 'R3-B3 DENY: a voided case is not linked');
select is((select v.status || '/' || coalesce(v.ias_id::text, '-') from public.biometric_violations v where v.id = pg_temp.v(6)::uuid) || '/' || pg_temp.n('biometric.escalate_to_ias', pg_temp.v(6)), 'pending/-/0',
          'DENY: ... and the violation is still pending, unlinked, with no row');
-- R7-B2: a case filed for the right violation but naming ANOTHER guard is refused; the same guard's case links
select alike(pg_temp.attempt('service', pg_temp.lnk(pg_temp.v(32), pg_temp.c(32), pg_temp.a(1))), 'P0001:%', 'R7-B2 DENY: a case filed for another guard is not linked');
select is((select v.status || '/' || coalesce(v.ias_id::text, '-') from public.biometric_violations v where v.id = pg_temp.v(32)::uuid) || '/' || pg_temp.n('biometric.escalate_to_ias', pg_temp.v(32)), 'pending/-/0',
          'DENY: ... and the violation is still pending, unlinked, with no row');
select is(pg_temp.attempt('service', pg_temp.lnk(pg_temp.v(33), pg_temp.c(33), pg_temp.a(1))), 'ok:1', 'R7-B2 ALLOW: a case filed for the same guard is linked');
select is((select v.status || '/' || v.ias_id::text from public.biometric_violations v where v.id = pg_temp.v(33)::uuid), 'escalated/' || pg_temp.c(33), 'ALLOW: ... and the violation is escalated to it');
-- a bad audit context is refused before the row changes
select alike(pg_temp.attempt('service', pg_temp.lnk(pg_temp.v(5), pg_temp.c(5), pg_temp.a(1), pg_temp.ctx('203.0.113.9', 'x', 'system'))), 'P0001:%', 'DENY: a system audit role is refused');

-- ===== 3b. R3-B1: a violation cannot be INSERTED already escalated or linked by a session ==========================================================
-- Catches: an admin-tier session (a read-only Manhour admin too) inserting a violation that starts out of the pending queue, with no Manhour check and no escalate event.
select alike(pg_temp.attempt(pg_temp.a(1), $$insert into public.biometric_violations (id, import_batch_id, detachment_id, guard_id, work_date, shift, violation_type, status)
                 values ('bb7bb7bb-0000-4000-8000-0000000000e1', 'ba7ba7ba-0000-4000-8000-000000000002', 'd7d7d7d7-0000-4000-8000-000000000001', 'e7e7e7e7-0000-4000-8000-000000000001', '2026-12-11', 'DS', 'no_time_in', 'escalated')$$),
            '42501:A violation is escalated only through the Escalate action.', 'R3-B1 DENY: a session cannot insert a violation as escalated');
select alike(pg_temp.attempt(pg_temp.a(3), $$insert into public.biometric_violations (id, import_batch_id, detachment_id, guard_id, work_date, shift, violation_type, status)
                 values ('bb7bb7bb-0000-4000-8000-0000000000e2', 'ba7ba7ba-0000-4000-8000-000000000002', 'd7d7d7d7-0000-4000-8000-000000000001', 'e7e7e7e7-0000-4000-8000-000000000001', '2026-12-12', 'DS', 'no_time_in', 'escalated')$$),
            '42501:%', 'DENY: nor can a read-only Manhour admin');
select alike(pg_temp.attempt(pg_temp.a(1), $$insert into public.biometric_violations (id, import_batch_id, detachment_id, guard_id, work_date, shift, violation_type, ias_id)
                 values ('bb7bb7bb-0000-4000-8000-0000000000e3', 'ba7ba7ba-0000-4000-8000-000000000002', 'd7d7d7d7-0000-4000-8000-000000000001', 'e7e7e7e7-0000-4000-8000-000000000001', '2026-12-13', 'DS', 'no_time_in', '1a71a71a-0000-4000-8000-000000000005')$$),
            '42501:%', 'DENY: nor can a session insert a violation already linked to a case (status left pending)');
select is(pg_temp.attempt(pg_temp.a(1), $$insert into public.biometric_violations (id, import_batch_id, detachment_id, guard_id, work_date, shift, violation_type)
                 values ('bb7bb7bb-0000-4000-8000-0000000000e4', 'ba7ba7ba-0000-4000-8000-000000000002', 'd7d7d7d7-0000-4000-8000-000000000001', 'e7e7e7e7-0000-4000-8000-000000000001', '2026-12-14', 'DS', 'no_time_in')$$),
          'ok:1', 'ALLOW: a session inserts an ordinary pending violation');
select is((select count(*)::int from public.biometric_violations where id in ('bb7bb7bb-0000-4000-8000-0000000000e1', 'bb7bb7bb-0000-4000-8000-0000000000e2', 'bb7bb7bb-0000-4000-8000-0000000000e3')), 0,
          'DENY: none of the refused inserts left a row');

-- ===== 3c. R4-B1: a LIVE case is detached (ias_id to NULL, status away from 'escalated', or a DELETE) only by a Manhour editor or the verified service role ======
-- Catches: a read-only Manhour admin (the table policy admits any admin-tier session) clearing ias_id / status on an escalated violation: the case stays open and the
-- violation, back in the pending queue, is escalated a second time. The IAS void cleanup (service role) and a Manhour editor must still detach.
select is((select public.link_biometric_violation_ias(pg_temp.v(7)::uuid, pg_temp.c(7)::uuid, pg_temp.a(1)::uuid, pg_temp.ctx(null, null)::jsonb))
        + (select public.link_biometric_violation_ias(pg_temp.v(8)::uuid, pg_temp.c(8)::uuid, pg_temp.a(1)::uuid, pg_temp.ctx(null, null)::jsonb))
        + (select public.link_biometric_violation_ias(pg_temp.v(9)::uuid, pg_temp.c(9)::uuid, pg_temp.a(1)::uuid, pg_temp.ctx(null, null)::jsonb))
        + (select public.link_biometric_violation_ias(pg_temp.v(10)::uuid, pg_temp.c(10)::uuid, pg_temp.a(1)::uuid, pg_temp.ctx(null, null)::jsonb)), 4,
          'four more violations are escalated to live cases through the function (the rows the detaches below are tried on)');
select alike(pg_temp.attempt(pg_temp.a(3), $$update public.biometric_violations set ias_id = null where id = 'bb7bb7bb-0000-4000-8000-000000000007'$$),
            '42501:%', 'R4-B1 DENY: a read-only Manhour admin cannot clear a live case''s link (ias_id to NULL)');
select alike(pg_temp.attempt(pg_temp.a(3), $$update public.biometric_violations set status = 'pending' where id = 'bb7bb7bb-0000-4000-8000-000000000007'$$),
            '42501:%', 'R4-B1 DENY: ... nor move the status away from escalated while the case stays linked');
select alike(pg_temp.attempt(pg_temp.a(3), $$update public.biometric_violations set ias_id = null, status = 'pending' where id = 'bb7bb7bb-0000-4000-8000-000000000007'$$),
            '42501:%', 'R4-B1 DENY: ... nor do both (the void cleanup''s statement, on a case that is not voided)');
select alike(pg_temp.attempt(pg_temp.a(3), $$delete from public.biometric_violations where id = 'bb7bb7bb-0000-4000-8000-000000000008'$$),
            '42501:%', 'R4-B1 DENY: a read-only Manhour admin cannot DELETE a linked / escalated violation');
-- a session whose claims merely SAY service_role (the effective role is authenticated) is not the service role
select alike(pg_temp.attempt(pg_temp.a(3), $q$do $d$ begin perform set_config('request.jwt.claims', '{"role":"service_role","sub":"b7b7b7b7-0000-4000-8000-0000000000a3"}', true);
                 update public.biometric_violations set ias_id = null, status = 'pending' where id = 'bb7bb7bb-0000-4000-8000-000000000007'; end $d$$q$),
            '42501:%', 'R4-B1 DENY: forged service_role claims on a read-only session do not open the detach');
select is((select string_agg(v.status || '/' || coalesce(v.ias_id::text, '-'), ',' order by v.id) from public.biometric_violations v where v.id in (pg_temp.v(7)::uuid, pg_temp.v(8)::uuid)),
          'escalated/' || pg_temp.c(7) || ',escalated/' || pg_temp.c(8), 'R4-B1 DENY: ... and both violations are still escalated to their live cases');
-- the allowed writers: the verified service role (lib/ias/correction-actions.ts voidIas, lib/ias/void-cleanup.ts), a Manhour editor (a classified admin)
select is(pg_temp.attempt('service', $$update public.biometric_violations set ias_id = null, status = 'pending' where id = 'bb7bb7bb-0000-4000-8000-000000000008'$$),
          'ok:1', 'R4-B1 ALLOW: the service role detaches a case (the IAS void cleanup)');
select is(pg_temp.attempt(pg_temp.a(4), $$update public.biometric_violations set ias_id = null, status = 'pending' where id = 'bb7bb7bb-0000-4000-8000-000000000007'$$),
          'ok:1', 'R4-B1 ALLOW: an admin whose classification may edit Manhour detaches a case');
select is(pg_temp.attempt(pg_temp.a(4), $$delete from public.biometric_violations where id = 'bb7bb7bb-0000-4000-8000-000000000009'$$),
          'ok:1', 'R4-B1 ALLOW: a Manhour editor deletes a linked / escalated violation');
select is(pg_temp.attempt('service', $$delete from public.biometric_violations where id = 'bb7bb7bb-0000-4000-8000-00000000000a'$$),
          'ok:1', 'R4-B1 ALLOW: the service role deletes a linked / escalated violation');
select is((select string_agg(v.status || '/' || coalesce(v.ias_id::text, '-'), ',' order by v.id) from public.biometric_violations v where v.id in (pg_temp.v(7)::uuid, pg_temp.v(8)::uuid)),
          'pending/-,pending/-', 'R4-B1 ALLOW: ... the two detached violations are pending with no case');
select is((select count(*)::int from public.biometric_violations where id in (pg_temp.v(9)::uuid, pg_temp.v(10)::uuid)), 0, 'R4-B1 ALLOW: ... and the two deleted rows are gone');
-- every other write of a read-only admin behaves as before
select is(pg_temp.attempt(pg_temp.a(3), $$update public.biometric_violations set reviewer_notes = 'pgtap readonly note' where id = 'bb7bb7bb-0000-4000-8000-000000000001'$$),
          'ok:1', 'R4-B1: a read-only admin''s update of another column of a linked row still runs');
select is(pg_temp.attempt(pg_temp.a(3), $$update public.biometric_violations set status = 'escalated', reviewer_notes = 'again' where id = 'bb7bb7bb-0000-4000-8000-000000000001'$$),
          'ok:1', 'R4-B1: ... and so does a status write that leaves the row escalated');
select is((select v.status || '/' || coalesce(v.ias_id::text, '-') from public.biometric_violations v where v.id = pg_temp.v(1)::uuid), 'escalated/' || pg_temp.c(1),
          'R4-B1: ... the linked row is still escalated to its case');
select is(pg_temp.attempt(pg_temp.a(3), $$update public.biometric_violations set status = 'resolved' where id = 'bb7bb7bb-0000-4000-8000-000000000003'$$),
          'ok:1', 'R4-B1: a read-only admin''s status change of an unlinked, non-escalated row still runs');
select is(pg_temp.attempt(pg_temp.a(3), $$delete from public.biometric_violations where id = 'bb7bb7bb-0000-4000-8000-0000000000e4'$$),
          'ok:1', 'R4-B1: ... and so does deleting a pending unlinked row');

-- ===== 3d. R5-B1, R5-B2, R5-B3: the retry's reset of a violation whose case was voided changes a row only while the case is voided AND the row is still escalated to it =====
-- Catches: (R5-B1) an unvoided case, just reopened, detached by the retry; (R5-B2) a non-escalated status ('exempt', ias_id kept) overwritten with 'pending' and
-- escalated again; (R5-B3) a reset that matched nothing reported as success, so the retry still allocates a blotter number and files a draft. The function returns the
-- rows it changed: 0 means "nothing changed, file nothing".
-- 11: escalated to a voided case;  12: escalated to a LIVE case;  13: 'exempt' with its voided case still linked;  14: escalated to a voided case, reset named another case
insert into public.biometric_violations (id, import_batch_id, detachment_id, guard_id, work_date, shift, violation_type) values
  ('bb7bb7bb-0000-4000-8000-00000000000b', 'ba7ba7ba-0000-4000-8000-000000000001', 'd7d7d7d7-0000-4000-8000-000000000001', 'e7e7e7e7-0000-4000-8000-000000000001', '2026-12-11', 'DS', 'no_time_in'),
  ('bb7bb7bb-0000-4000-8000-00000000000c', 'ba7ba7ba-0000-4000-8000-000000000001', 'd7d7d7d7-0000-4000-8000-000000000001', 'e7e7e7e7-0000-4000-8000-000000000001', '2026-12-12', 'DS', 'no_time_in'),
  ('bb7bb7bb-0000-4000-8000-00000000000d', 'ba7ba7ba-0000-4000-8000-000000000001', 'd7d7d7d7-0000-4000-8000-000000000001', 'e7e7e7e7-0000-4000-8000-000000000001', '2026-12-13', 'DS', 'no_time_in'),
  ('bb7bb7bb-0000-4000-8000-00000000000e', 'ba7ba7ba-0000-4000-8000-000000000001', 'd7d7d7d7-0000-4000-8000-000000000001', 'e7e7e7e7-0000-4000-8000-000000000001', '2026-12-14', 'DS', 'no_time_in');
insert into public.ias_records (id, guard_id, detachment_id, filed_by, blotter_case_no, source_type, source_id) values
  ('1a71a71a-0000-4000-8000-00000000000b', 'e7e7e7e7-0000-4000-8000-000000000001', 'd7d7d7d7-0000-4000-8000-000000000001', 'b7b7b7b7-0000-4000-8000-0000000000a1', 'PGT-BIO-2026-0011', 'biometric_violation', 'bb7bb7bb-0000-4000-8000-00000000000b'),
  ('1a71a71a-0000-4000-8000-00000000000c', 'e7e7e7e7-0000-4000-8000-000000000001', 'd7d7d7d7-0000-4000-8000-000000000001', 'b7b7b7b7-0000-4000-8000-0000000000a1', 'PGT-BIO-2026-0012', 'biometric_violation', 'bb7bb7bb-0000-4000-8000-00000000000c'),
  ('1a71a71a-0000-4000-8000-00000000000d', 'e7e7e7e7-0000-4000-8000-000000000001', 'd7d7d7d7-0000-4000-8000-000000000001', 'b7b7b7b7-0000-4000-8000-0000000000a1', 'PGT-BIO-2026-0013', 'biometric_violation', 'bb7bb7bb-0000-4000-8000-00000000000d'),
  ('1a71a71a-0000-4000-8000-00000000000e', 'e7e7e7e7-0000-4000-8000-000000000001', 'd7d7d7d7-0000-4000-8000-000000000001', 'b7b7b7b7-0000-4000-8000-0000000000a1', 'PGT-BIO-2026-0014', 'biometric_violation', 'bb7bb7bb-0000-4000-8000-00000000000e');
-- the reset as the service role (the app's admin client); returns the function's count (the claims are set here, not left over from an earlier statement)
create function pg_temp.rst(v text, c text, actor text) returns int language plpgsql as $f$
declare n int;
begin
  set local role service_role;
  perform set_config('request.jwt.claims', '{"role":"service_role"}', true);
  select public.reset_biometric_violation_voided_link(v::uuid, c::uuid, actor::uuid) into n;
  reset role;
  return n;
end $f$;
select is((select public.link_biometric_violation_ias(pg_temp.v(11)::uuid, pg_temp.c(11)::uuid, pg_temp.a(1)::uuid, pg_temp.ctx(null, null)::jsonb))
        + (select public.link_biometric_violation_ias(pg_temp.v(12)::uuid, pg_temp.c(12)::uuid, pg_temp.a(1)::uuid, pg_temp.ctx(null, null)::jsonb))
        + (select public.link_biometric_violation_ias(pg_temp.v(13)::uuid, pg_temp.c(13)::uuid, pg_temp.a(1)::uuid, pg_temp.ctx(null, null)::jsonb))
        + (select public.link_biometric_violation_ias(pg_temp.v(14)::uuid, pg_temp.c(14)::uuid, pg_temp.a(1)::uuid, pg_temp.ctx(null, null)::jsonb)), 4,
          'R5: four violations are escalated through the function (the rows the resets are tried on)');
select set_config('request.jwt.claims', '', true);
-- 13: an exemption that kept its case link (resolveBioViolation sets the status without clearing ias_id); 11, 13 and 14: their cases are voided
update public.biometric_violations set status = 'exempt' where id = 'bb7bb7bb-0000-4000-8000-00000000000d';
update public.ias_records set voided_at = now(), voided_by = 'b7b7b7b7-0000-4000-8000-0000000000a1', void_reason = 'pgtap void'
  where id in ('1a71a71a-0000-4000-8000-00000000000b', '1a71a71a-0000-4000-8000-00000000000d', '1a71a71a-0000-4000-8000-00000000000e');
select is(pg_temp.rst(pg_temp.v(12), pg_temp.c(12), pg_temp.a(1)), 0, 'R5-B1 DENY: a case that is NOT voided (just unvoided) is not detached: 0 rows');
select is((select v.status || '/' || coalesce(v.ias_id::text, '-') from public.biometric_violations v where v.id = pg_temp.v(12)::uuid), 'escalated/' || pg_temp.c(12),
          'R5-B1 DENY: ... the violation is still escalated to its live case');
select is(pg_temp.rst(pg_temp.v(13), pg_temp.c(13), pg_temp.a(1)), 0, 'R5-B2 DENY: a non-escalated (exempt) row is not reset: 0 rows');
select is((select v.status || '/' || coalesce(v.ias_id::text, '-') from public.biometric_violations v where v.id = pg_temp.v(13)::uuid), 'exempt/' || pg_temp.c(13),
          'R5-B2 DENY: ... the exemption is untouched');
select is(pg_temp.rst(pg_temp.v(14), pg_temp.c(11), pg_temp.a(1)), 0, 'R5-B3 DENY: a reset naming a case the violation is not linked to changes no row (0, never a silent success)');
select is((select v.status || '/' || coalesce(v.ias_id::text, '-') from public.biometric_violations v where v.id = pg_temp.v(14)::uuid), 'escalated/' || pg_temp.c(14),
          'R5-B3 DENY: ... the violation is untouched');
select alike(pg_temp.attempt(pg_temp.a(1), format('select public.reset_biometric_violation_voided_link(%L, %L, %L)', pg_temp.v(14), pg_temp.c(14), pg_temp.a(1))),
            '42501:%', 'DENY: a signed-in Manhour editor cannot call the reset (service role only)');
select ok(not has_function_privilege('anon', 'public.reset_biometric_violation_voided_link(uuid, uuid, uuid)', 'EXECUTE')
          and not has_function_privilege('authenticated', 'public.reset_biometric_violation_voided_link(uuid, uuid, uuid)', 'EXECUTE')
          and has_function_privilege('service_role', 'public.reset_biometric_violation_voided_link(uuid, uuid, uuid)', 'EXECUTE'),
          'DENY: reset_biometric_violation_voided_link is service_role only (no anon, no authenticated)');
select is(pg_temp.rst(pg_temp.v(11), pg_temp.c(11), pg_temp.a(1)), 1, 'ALLOW: an escalated violation linked to a voided case is reset by the service role: 1 row');
select is((select v.status || '/' || coalesce(v.ias_id::text, '-') from public.biometric_violations v where v.id = pg_temp.v(11)::uuid), 'pending/-',
          'ALLOW: ... and it is pending with no case (the detach guard lets the service role through)');
select is(pg_temp.rst(pg_temp.v(14), pg_temp.c(14), pg_temp.a(1)), 1, 'ALLOW: the matching reset still works after a refused one');

-- ===== 3e. R6-B1 / R6-B4: one live case per violation, and the reset checks the actor's Manhour edit right ==========================================
-- Catches: (R6-B1) a retry files a replacement while a reviewer reopens the old case (or an old case is unvoided next to a newer escalation): two live cases name one
-- violation; (R6-B4) the service-role reset commits for a reviewer who lost Manhour edit, and the link that follows cannot roll it back.
insert into public.biometric_violations (id, import_batch_id, detachment_id, guard_id, work_date, shift, violation_type) values
  ('bb7bb7bb-0000-4000-8000-00000000000f', 'ba7ba7ba-0000-4000-8000-000000000001', 'd7d7d7d7-0000-4000-8000-000000000001', 'e7e7e7e7-0000-4000-8000-000000000001', '2026-12-15', 'DS', 'no_time_in');
insert into public.ias_records (id, guard_id, detachment_id, filed_by, blotter_case_no, source_type, source_id) values
  ('1a71a71a-0000-4000-8000-00000000000f', 'e7e7e7e7-0000-4000-8000-000000000001', 'd7d7d7d7-0000-4000-8000-000000000001', 'b7b7b7b7-0000-4000-8000-0000000000a1', 'PGT-BIO-2026-0015', 'biometric_violation', 'bb7bb7bb-0000-4000-8000-00000000000f');
select alike(pg_temp.attempt('service', $$insert into public.ias_records (id, guard_id, detachment_id, filed_by, blotter_case_no, source_type, source_id) values
    ('1a71a71a-0000-4000-8000-000000000010', 'e7e7e7e7-0000-4000-8000-000000000001', 'd7d7d7d7-0000-4000-8000-000000000001', 'b7b7b7b7-0000-4000-8000-0000000000a1', 'PGT-BIO-2026-0016', 'biometric_violation', 'bb7bb7bb-0000-4000-8000-00000000000f')$$),
            '23505:%', 'R6-B1 DENY: a second LIVE case for the same violation is refused');
select is(public.link_biometric_violation_ias(pg_temp.v(15)::uuid, pg_temp.c(15)::uuid, pg_temp.a(1)::uuid, pg_temp.ctx(null, null)::jsonb), 1, 'R6-B4: violation 15 is escalated to its case');
update public.ias_records set voided_at = now(), voided_by = 'b7b7b7b7-0000-4000-8000-0000000000a1', void_reason = 'pgtap void' where id = '1a71a71a-0000-4000-8000-00000000000f';
select alike(pg_temp.attempt('service', format('select public.reset_biometric_violation_voided_link(%L, %L, %L)', pg_temp.v(15), pg_temp.c(15), pg_temp.a(3))),
            '42501:%', 'R6-B4 DENY: the reset for an actor whose classification is read-only on Manhour is refused');
select is((select v.status || '/' || coalesce(v.ias_id::text, '-') from public.biometric_violations v where v.id = pg_temp.v(15)::uuid), 'escalated/' || pg_temp.c(15),
          'R6-B4 DENY: ... and the violation is untouched');
select is(pg_temp.rst(pg_temp.v(15), pg_temp.c(15), pg_temp.a(1)), 1, 'R6-B4 ALLOW: the reset for a Manhour editor still resets the row');
-- the old case is voided now: a replacement case is allowed next to it
select is(pg_temp.attempt('service', $$insert into public.ias_records (id, guard_id, detachment_id, filed_by, blotter_case_no, source_type, source_id) values
    ('1a71a71a-0000-4000-8000-000000000010', 'e7e7e7e7-0000-4000-8000-000000000001', 'd7d7d7d7-0000-4000-8000-000000000001', 'b7b7b7b7-0000-4000-8000-0000000000a1', 'PGT-BIO-2026-0016', 'biometric_violation', 'bb7bb7bb-0000-4000-8000-00000000000f')$$),
          'ok:1', 'R6-B1 ALLOW: a voided case plus ONE live case for the same violation');
select alike(pg_temp.attempt('service', $$update public.ias_records set voided_at = null, voided_by = null, void_reason = null where id = '1a71a71a-0000-4000-8000-00000000000f'$$),
            '23505:%', 'R6-B1 DENY: un-voiding the old case while the replacement is live is refused');
-- other source types are not covered by the index
select is(pg_temp.attempt('service', $$insert into public.ias_records (guard_id, detachment_id, filed_by, blotter_case_no, source_type, source_id) values
    ('e7e7e7e7-0000-4000-8000-000000000001', 'd7d7d7d7-0000-4000-8000-000000000001', 'b7b7b7b7-0000-4000-8000-0000000000a1', 'PGT-EXT-2026-0001', 'extension_review', 'bb7bb7bb-0000-4000-8000-0000000000f1')$$),
          'ok:1', 'R6-B1 ALLOW: a live case of another source type');
select is(pg_temp.attempt('service', $$insert into public.ias_records (guard_id, detachment_id, filed_by, blotter_case_no, source_type, source_id) values
    ('e7e7e7e7-0000-4000-8000-000000000001', 'd7d7d7d7-0000-4000-8000-000000000001', 'b7b7b7b7-0000-4000-8000-0000000000a1', 'PGT-EXT-2026-0002', 'extension_review', 'bb7bb7bb-0000-4000-8000-0000000000f1')$$),
          'ok:1', 'R6-B1 ALLOW: ... and a second live case of that type for the same source (not covered)');
select ok(exists (select 1 from pg_index i join pg_class c on c.oid = i.indexrelid where c.relname = 'ias_records_biometric_source_live_uniq' and i.indisunique
                  and i.indrelid = 'public.ias_records'::regclass and pg_get_expr(i.indpred, i.indrelid) like '%biometric_violation%' and pg_get_expr(i.indpred, i.indrelid) like '%voided_at IS NULL%'),
          'R6-B1: the unique index exists, partial on biometric_violation and live cases');

-- ===== 4. a service session whose JWT `sub` is not a uuid still writes (auth.uid() would raise 22P02) =================================
-- Catches: the audit trigger reading auth.uid() unguarded, so a publish / a link that succeeds on the base aborts; it is the system actor instead.
-- (both writes are reachable only through the functions' switches, which a plain session cannot pass: the triggers are run under the switch itself, with no actor)
select is(pg_temp.attempt('service-bad-sub', $q$do $d$ begin perform set_config('ew.biometric_publish', 'ba7ba7ba-0000-4000-8000-000000000005', true);
            update public.biometric_import_batches set status = 'published' where id = 'ba7ba7ba-0000-4000-8000-000000000005'; perform set_config('ew.biometric_publish', '', true); end $d$$q$), 'ok:0',
          'a service session with a non-uuid sub runs the publish trigger');
select is(pg_temp.attempt('service-bad-sub', $q$do $d$ begin perform set_config('ew.biometric_link', 'bb7bb7bb-0000-4000-8000-000000000003', true);
            update public.biometric_violations set ias_id = '1a71a71a-0000-4000-8000-000000000003' where id = 'bb7bb7bb-0000-4000-8000-000000000003' and ias_id is null; perform set_config('ew.biometric_link', '', true); end $d$$q$), 'ok:0',
          'a service session with a non-uuid sub runs the escalate trigger');
select is((select array_agg(row(a.action, a.actor_id, a.actor_email, a.actor_role)::text order by a.action) from public.audit_log a
            where a.resource_id in (pg_temp.b(5), pg_temp.v(3))),
          array[row('biometric.escalate_to_ias', null::uuid, null::text, 'system')::text, row('biometric.publish_batch', null::uuid, null::text, 'system')::text],
          'both writes recorded one system-actor row each');

-- ===== 5. R1-B3 / R2-B5: the ip is trimmed and sanitised, the user agent capped ===============================================================
select is(pg_temp.attempt('service', pg_temp.pub(pg_temp.b(6), pg_temp.a(1), pg_temp.ctx(' 203.0.113.9 ', repeat('u', 600)))), 'ok:1', 'ALLOW: a publish with a padded ip and a 600-character user agent');
select is((select row(a.ip, length(a.user_agent))::text from public.audit_log a where a.action = 'biometric.publish_batch' and a.resource_id = pg_temp.b(6)),
          row('203.0.113.9'::text, 512)::text, 'the ip is trimmed; the user agent is capped at 512 characters');
select is(pg_temp.attempt('service', pg_temp.pub(pg_temp.b(7), pg_temp.a(1), pg_temp.ctx('not-an-ip', ''))), 'ok:1', 'a malformed ip does not abort the publish');
select is((select row(a.ip, a.user_agent)::text from public.audit_log a where a.action = 'biometric.publish_batch' and a.resource_id = pg_temp.b(7)),
          row(null::text, null::text)::text, 'a malformed ip and an empty user agent are stored as NULL');
-- the link takes the same sanitising (case 4 is the one filed for violation 4)
select is(pg_temp.attempt('service', pg_temp.lnk(pg_temp.v(4), pg_temp.c(2), pg_temp.a(1), pg_temp.ctx('not-an-ip', 'pgtap-agent/3.0'))), 'ok:1', 'ALLOW: a link with a malformed ip');
select is((select row(a.ip, a.user_agent)::text from public.audit_log a where a.action = 'biometric.escalate_to_ias' and a.resource_id = pg_temp.v(4)),
          row(null::text, 'pgtap-agent/3.0'::text)::text, 'the link''s row has a NULL ip and the user agent');
-- R3-B2: the void cleanup (lib/ias/correction-actions.ts) puts an escalated violation back to pending with ias_id NULL: a session may still do that
select is(pg_temp.attempt(pg_temp.a(1), $$update public.biometric_violations set ias_id = null, status = 'pending' where id = 'bb7bb7bb-0000-4000-8000-000000000004'$$),
          'ok:1', 'ALLOW: clearing a violation''s case (void cleanup) still works for a session');
select is((select v.status || '/' || coalesce(v.ias_id::text, '-') from public.biometric_violations v where v.id = pg_temp.v(4)::uuid), 'pending/-', 'ALLOW: ... and the violation is pending with no case');
-- the link keeps today's WHERE: a violation that is no longer pending (a decision or a merge got there first) is not overwritten
update public.biometric_violations set status = 'auto_resolved' where id = 'bb7bb7bb-0000-4000-8000-000000000002';
select is((select public.link_biometric_violation_ias(pg_temp.v(2)::uuid, pg_temp.c(3)::uuid, pg_temp.a(1)::uuid, pg_temp.ctx(null, null)::jsonb)), 0,
          'DENY: a violation that is no longer pending is not linked (0 rows)');
select is((select v.ias_id::text from public.biometric_violations v where v.id = pg_temp.v(2)::uuid), null, 'DENY: ... and it still has no case');
select is(pg_temp.n('biometric.escalate_to_ias', pg_temp.v(2)), 0, 'a violation nobody linked has no row');

-- ===== 6. R1-B1, R2-B6: the old app's own row is dropped only as a duplicate of the trigger's row ================================================
-- Catches: the migration applied while the old app still serves; its logAuditEvent would add a second row (or credit a re-read publish to the wrong reviewer),
-- while a request that committed JUST BEFORE the migration (no trigger, so no row) must keep its only row.
select is(pg_temp.attempt('service', $$insert into public.audit_log (actor_role, action, resource_type, resource_id, metadata) values ('admin', 'biometric.publish_batch', 'biometric_import_batch', 'ba7ba7ba-0000-4000-8000-000000000001', '{}')$$), 'ok:0',
          'DENY: an app-side biometric.publish_batch row for a batch the trigger already logged is silently dropped');
select is(pg_temp.attempt('service', $$insert into public.audit_log (actor_role, action, resource_type, resource_id, metadata) values ('admin', 'biometric.escalate_to_ias', 'biometric_violation', 'bb7bb7bb-0000-4000-8000-000000000001', '{"ias_id": "1a71a71a-0000-4000-8000-000000000001", "blotter_case_no": "PGT-BIO-2026-0001"}')$$), 'ok:0',
          'DENY: an app-side biometric.escalate_to_ias row for the same violation AND case the trigger already logged is silently dropped');
select is(pg_temp.n('biometric.publish_batch', pg_temp.b(1)) + pg_temp.n('biometric.escalate_to_ias', pg_temp.v(1)), 2, 'the trigger''s two rows are the only ones');
-- R3-B4: the same violation re-escalated to a DIFFERENT case (the first case was voided): the earlier case's row must not swallow the new case's only row
select is(pg_temp.attempt('service', $$insert into public.audit_log (actor_role, action, resource_type, resource_id, metadata) values ('admin', 'biometric.escalate_to_ias', 'biometric_violation', 'bb7bb7bb-0000-4000-8000-000000000001', '{"ias_id": "1a71a71a-0000-4000-8000-000000000002", "blotter_case_no": "PGT-BIO-2026-0002"}')$$), 'ok:1',
          'R3-B4 ALLOW: an app-side escalate row for the same violation but ANOTHER case is KEPT');
select is(pg_temp.attempt('service', $$insert into public.audit_log (actor_role, action, resource_type, resource_id, metadata) values ('admin', 'biometric.escalate_to_ias', 'biometric_violation', 'bb7bb7bb-0000-4000-8000-000000000001', '{"ias_id": "1a71a71a-0000-4000-8000-000000000002", "blotter_case_no": "PGT-BIO-2026-0002"}')$$), 'ok:0',
          'DENY: ... and a second app-side row for that other case is dropped as its duplicate');
select is(pg_temp.attempt('service', $$insert into public.audit_log (actor_role, action, resource_type, resource_id, metadata) values ('admin', 'biometric.publish_batch', 'biometric_import_batch', 'ba7ba7ba-0000-4000-8000-0000000000ff', '{}')$$), 'ok:1',
          'R2-B6 ALLOW: an app-side publish row with NO trigger row (a request that committed just before the migration) is KEPT');
select is(pg_temp.attempt('service', $$insert into public.audit_log (actor_role, action, resource_type, resource_id, metadata) values ('admin', 'biometric.escalate_to_ias', 'biometric_violation', 'bb7bb7bb-0000-4000-8000-0000000000ff', '{}')$$), 'ok:1',
          'R2-B6 ALLOW: an app-side escalate row with NO trigger row is KEPT');
select is(pg_temp.attempt('service', $$insert into public.audit_log (actor_role, action, resource_type, resource_id, metadata) values ('admin', 'biometric.publish_batch', 'biometric_import_batch', 'ba7ba7ba-0000-4000-8000-0000000000ff', '{}')$$), 'ok:0',
          'DENY: ... and a second app-side row for that same batch is dropped as a duplicate of the kept one');
select is(pg_temp.attempt('service', $$insert into public.audit_log (actor_role, action, resource_type, resource_id, metadata) values ('admin', 'biometric.bulk_ack', 'biometric_import_batch', 'ba7ba7ba-0000-4000-8000-000000000001', '{}')$$), 'ok:1',
          'ALLOW: another action''s app-side insert is untouched');
select ok(not has_function_privilege('authenticated', 'public.audit_log_biometric_writer_guard()', 'EXECUTE') and not has_function_privilege('anon', 'public.audit_log_biometric_writer_guard()', 'EXECUTE')
          and not has_function_privilege('authenticated', 'public.biometric_publish_guard()', 'EXECUTE') and not has_function_privilege('anon', 'public.biometric_publish_guard()', 'EXECUTE')
          and not has_function_privilege('authenticated', 'public.biometric_violation_link_guard()', 'EXECUTE') and not has_function_privilege('anon', 'public.biometric_violation_link_guard()', 'EXECUTE')
          and not has_function_privilege('authenticated', 'public.biometric_violation_detach_guard()', 'EXECUTE') and not has_function_privilege('anon', 'public.biometric_violation_detach_guard()', 'EXECUTE'),
          'DENY: the four guard trigger functions are closed to the session roles');

select * from finish();
rollback;
