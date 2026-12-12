-- Proof for 20270126110200_ias_void_source_retry.sql, run by `supabase test db` (scripts/verify.mjs `db` step).
--
-- Under test: retry_ias_void_source_cleanup(p_ias_id, p_actor, p_audit, p_reason), the source cleanup retry of an already-voided IAS case, SERVICE-ROLE ONLY.
-- Named failures this catches:
--   * R1-B1: a retry that read the case as voided detaches the source of a case an Un-void has made LIVE again (the function re-checks voided_at under a row lock);
--   * R1-B2: a biometric retry puts an exempt / acknowledged violation back to pending (only a row still 'escalated' to the case is reset; others lose just the link);
--   * R1-B3: a retry that changed nothing (no source, or a source that moved to a replacement case) is not a success: the function returns 0 and writes no audit row;
--   * R1-B4: the source write commits with no audit row (the row is written in the function's own transaction), or a no-op retry adds a second 'void' row;
--   * R2-B2: a case that is live again answers -1 (not 0 = "voided, nothing linked"), so the app can refuse instead of reporting "nothing to re-open";
--   * R2-B3: an actor whose Discipline right is gone (no classification, a read-only one, an inactive profile) still commits a cleanup: the function refuses 42501;
--   * R2-B4: a discipline_officer-only editor (audit label 'anonymous') is refused although the app let them void;
--   * R3-B2: the audit row takes its actor_role from p_audit: an administrator whose app-side profile read failed ('anonymous') is recorded as anonymous (the function derives it from the profile);
--     (R3-B1, the profile / restriction rows locked FOR SHARE before the case lock, is a concurrency property: the sql-arms spec 20270126110200-ias-void-retry-actor-lock.mjs);
--   * a session role gains EXECUTE (it could pick the ip / user agent / actor a row records), or a bad audit context (anonymous / system) is accepted.
-- Executed as the REAL roles (`set local role` + request.jwt.claims). Synthetic fixtures only; everything rolls back.
begin;
create extension if not exists pgtap with schema extensions;
select plan(45);

-- ---- fixtures (as the privileged connection) -----------------------------------------------------------------------
insert into auth.users (id, email, aud, role) values
  ('b8b8b8b8-0000-4000-8000-0000000000a1', 'pgtap-ias-retry@pgtap.invalid', 'authenticated', 'authenticated');
update public.profiles set roles = array['super_admin', 'admin'], status = 'active' where id = 'b8b8b8b8-0000-4000-8000-0000000000a1';
insert into public.clients (id, name, gapless_store_groups) values ('c8c8c8c8-0000-4000-8000-000000000001', 'pgTAP IAS Retry Client', false);
insert into public.detachments (id, name, area, city, client_id, start_date, status, end_date)
  values ('d8d8d8d8-0000-4000-8000-000000000001', 'pgTAP IAS Retry D1', 'NCR', 'Pgtap City', 'c8c8c8c8-0000-4000-8000-000000000001', '2025-01-01', 'operational', null);
insert into public.employees (id, employee_type, status, guard_code, position)
  values ('e8e8e8e8-0000-4000-8000-000000000001', 'guard', 'on_duty', 'PGT-IAS-1', 'Security Guard');
insert into public.biometric_import_batches (id, detachment_id, uploaded_by, period_start, period_end, file_path, original_filename, status)
  values ('ba8ba8ba-0000-4000-8000-000000000001', 'd8d8d8d8-0000-4000-8000-000000000001', 'b8b8b8b8-0000-4000-8000-0000000000a1', '2026-11-01', '2026-11-15', 'pgtap/ias.csv', 'ias.csv', 'ready');
-- violations 1..6 and 8, 9 (outside the batch period: nothing here is published)
insert into public.biometric_violations (id, import_batch_id, detachment_id, guard_id, work_date, shift, violation_type)
select ('bb8bb8bb-0000-4000-8000-' || lpad(to_hex(n), 12, '0'))::uuid, 'ba8ba8ba-0000-4000-8000-000000000001', 'd8d8d8d8-0000-4000-8000-000000000001',
       'e8e8e8e8-0000-4000-8000-000000000001', date '2026-12-01' + n, 'DS', 'no_time_in'
  from unnest(array[1, 2, 3, 6, 8, 9]) n;
-- cases: 1 voided (violation 1 escalated), 2 voided (violation 2 exempt, link kept), 3 LIVE (violation 3), 4 voided single-post, 5 voided with no source,
-- 6 voided and REPLACED by live case 7 (violation 6 is escalated to case 7), 8 voided (violation 8), 9 voided (violation 9)
insert into public.ias_records (id, guard_id, detachment_id, filed_by, blotter_case_no, source_type, source_id)
select ('1a81a81a-0000-4000-8000-' || lpad(to_hex(n), 12, '0'))::uuid, 'e8e8e8e8-0000-4000-8000-000000000001', 'd8d8d8d8-0000-4000-8000-000000000001',
       'b8b8b8b8-0000-4000-8000-0000000000a1', 'PGT-IAS-2026-' || lpad(n::text, 4, '0'), 'biometric_violation', ('bb8bb8bb-0000-4000-8000-' || lpad(to_hex(n), 12, '0'))::uuid
  from unnest(array[1, 2, 3, 8, 9]) n;
insert into public.ias_records (id, guard_id, detachment_id, filed_by, blotter_case_no, source_type, source_id, voided_at, voided_by, void_reason) values
  ('1a81a81a-0000-4000-8000-000000000006', 'e8e8e8e8-0000-4000-8000-000000000001', 'd8d8d8d8-0000-4000-8000-000000000001', 'b8b8b8b8-0000-4000-8000-0000000000a1', 'PGT-IAS-2026-0006',
   'biometric_violation', 'bb8bb8bb-0000-4000-8000-000000000006', now(), 'b8b8b8b8-0000-4000-8000-0000000000a1', 'pgtap void'),
  ('1a81a81a-0000-4000-8000-000000000004', 'e8e8e8e8-0000-4000-8000-000000000001', 'd8d8d8d8-0000-4000-8000-000000000001', 'b8b8b8b8-0000-4000-8000-0000000000a1', 'PGT-IAS-2026-0004',
   'single_post_recon', null, now(), 'b8b8b8b8-0000-4000-8000-0000000000a1', 'pgtap void'),
  ('1a81a81a-0000-4000-8000-000000000005', 'e8e8e8e8-0000-4000-8000-000000000001', 'd8d8d8d8-0000-4000-8000-000000000001', 'b8b8b8b8-0000-4000-8000-0000000000a1', 'PGT-IAS-2026-0005',
   null, null, now(), 'b8b8b8b8-0000-4000-8000-0000000000a1', 'pgtap void');
insert into public.ias_records (id, guard_id, detachment_id, filed_by, blotter_case_no, source_type, source_id) values
  ('1a81a81a-0000-4000-8000-000000000007', 'e8e8e8e8-0000-4000-8000-000000000001', 'd8d8d8d8-0000-4000-8000-000000000001', 'b8b8b8b8-0000-4000-8000-0000000000a1', 'PGT-IAS-2026-0007',
   'biometric_violation', 'bb8bb8bb-0000-4000-8000-000000000006');
insert into public.single_post_recon_escalations (id, guard_id, detachment_id, flag_code, period_start, period_end, work_dates, narrative, ias_id, filed_by)
  values ('5b8b8b8b-0000-4000-8000-000000000001', 'e8e8e8e8-0000-4000-8000-000000000001', 'd8d8d8d8-0000-4000-8000-000000000001', 'unbacked_dtr', '2026-11-01', '2026-11-15',
          array['2026-11-02'::date], 'pgtap narrative', '1a81a81a-0000-4000-8000-000000000004', 'b8b8b8b8-0000-4000-8000-0000000000a1');

-- R2-B3 / R2-B4 actors: a2 admin with the discipline classification, a3 legacy discipline_officer only, a4 admin with hr only, a5 admin with discipline (made read-only
-- later), a6 a super_admin whose profile is inactive
insert into auth.users (id, email, aud, role) select ('b8b8b8b8-0000-4000-8000-0000000000a' || n)::uuid, 'pgtap-ias-retry-' || n || '@pgtap.invalid', 'authenticated', 'authenticated'
  from unnest(array[2, 3, 4, 5, 6]) n;
update public.profiles set roles = array['admin'], admin_classifications = array['discipline'], status = 'active' where id = 'b8b8b8b8-0000-4000-8000-0000000000a2';
update public.profiles set roles = array['discipline_officer'], status = 'active' where id = 'b8b8b8b8-0000-4000-8000-0000000000a3';
update public.profiles set roles = array['admin'], admin_classifications = array['hr'], status = 'active' where id = 'b8b8b8b8-0000-4000-8000-0000000000a4';
update public.profiles set roles = array['admin'], admin_classifications = array['discipline'], status = 'active' where id = 'b8b8b8b8-0000-4000-8000-0000000000a5';
update public.profiles set roles = array['super_admin', 'admin'], status = 'inactive' where id = 'b8b8b8b8-0000-4000-8000-0000000000a6';

-- helpers -------------------------------------------------------------------------------------------------------------
create function pg_temp.v(n int) returns text language sql as $f$ select 'bb8bb8bb-0000-4000-8000-' || lpad(to_hex(n), 12, '0') $f$;
create function pg_temp.c(n int) returns text language sql as $f$ select '1a81a81a-0000-4000-8000-' || lpad(to_hex(n), 12, '0') $f$;
create function pg_temp.ctx(p_ip text, p_ua text, p_role text default 'super_admin') returns jsonb language sql as $f$
  select json_build_object('actor_email', 'PgTap-Ias-Retry@pgtap.invalid', 'actor_role', p_role, 'ip', p_ip, 'user_agent', p_ua)::jsonb
$f$;
-- the retry as the service role (the app's admin client); returns the function's count
create function pg_temp.retry(c text, ctx jsonb default null, p_reason text default null) returns int language plpgsql as $f$
declare n int;
begin
  set local role service_role;
  perform set_config('request.jwt.claims', '{"role":"service_role"}', true);
  select public.retry_ias_void_source_cleanup(c::uuid, 'b8b8b8b8-0000-4000-8000-0000000000a1', coalesce(ctx, pg_temp.ctx(null, null)), p_reason) into n;
  reset role;
  return n;
end $f$;
-- the same call as a named role; 'ok:<value>' or '<sqlstate>:<message>'
create function pg_temp.attempt(who text, c text, ctx jsonb default null, actor text default 'b8b8b8b8-0000-4000-8000-0000000000a1') returns text language plpgsql as $f$
declare n int;
begin
  if who = 'service' then
    set local role service_role;
    perform set_config('request.jwt.claims', '{"role":"service_role"}', true);
  elsif who = 'anon' then
    set local role anon;
    perform set_config('request.jwt.claims', '{"role":"anon"}', true);
  else
    set local role authenticated;
    perform set_config('request.jwt.claims', json_build_object('sub', who, 'role', 'authenticated')::text, true);
  end if;
  begin
    select public.retry_ias_void_source_cleanup(c::uuid, actor::uuid, coalesce(ctx, pg_temp.ctx(null, null)), null) into n;
    reset role;
    return 'ok:' || n;
  exception when others then
    reset role;
    return sqlstate || ':' || sqlerrm;
  end;
end $f$;
create function pg_temp.audits(c text) returns int language sql as $f$
  select count(*)::int from public.audit_log where action = 'ias_record.void' and resource_type = 'ias_records' and resource_id = c
$f$;
create function pg_temp.vio(n int) returns text language sql as $f$
  select v.status || '/' || coalesce(v.ias_id::text, '-') from public.biometric_violations v where v.id = pg_temp.v(n)::uuid
$f$;

-- escalate violations 1, 2, 3, 8, 9 to their cases and violation 6 to its replacement (case 7), through the link function (the only way to link)
select is((select public.link_biometric_violation_ias(pg_temp.v(1)::uuid, pg_temp.c(1)::uuid, 'b8b8b8b8-0000-4000-8000-0000000000a1', pg_temp.ctx(null, null)))
        + (select public.link_biometric_violation_ias(pg_temp.v(2)::uuid, pg_temp.c(2)::uuid, 'b8b8b8b8-0000-4000-8000-0000000000a1', pg_temp.ctx(null, null)))
        + (select public.link_biometric_violation_ias(pg_temp.v(3)::uuid, pg_temp.c(3)::uuid, 'b8b8b8b8-0000-4000-8000-0000000000a1', pg_temp.ctx(null, null)))
        + (select public.link_biometric_violation_ias(pg_temp.v(6)::uuid, pg_temp.c(7)::uuid, 'b8b8b8b8-0000-4000-8000-0000000000a1', pg_temp.ctx(null, null)))
        + (select public.link_biometric_violation_ias(pg_temp.v(8)::uuid, pg_temp.c(8)::uuid, 'b8b8b8b8-0000-4000-8000-0000000000a1', pg_temp.ctx(null, null)))
        + (select public.link_biometric_violation_ias(pg_temp.v(9)::uuid, pg_temp.c(9)::uuid, 'b8b8b8b8-0000-4000-8000-0000000000a1', pg_temp.ctx(null, null))), 6,
        'fixtures: six violations are escalated through the link function');
select set_config('request.jwt.claims', '', true);
-- violation 2: a reviewer exempted it after the failed void (resolveBioViolation sets the status and leaves ias_id)
update public.biometric_violations set status = 'exempt' where id = pg_temp.v(2)::uuid;
-- cases 1, 2, 8, 9 are voided (case 3 stays live)
update public.ias_records set voided_at = now(), voided_by = 'b8b8b8b8-0000-4000-8000-0000000000a1', void_reason = 'pgtap void'
  where id in (pg_temp.c(1)::uuid, pg_temp.c(2)::uuid, pg_temp.c(8)::uuid, pg_temp.c(9)::uuid);

-- ===== 1. grants ===========================================================================================================
select ok(not has_function_privilege('anon', 'public.retry_ias_void_source_cleanup(uuid, uuid, jsonb, text)', 'EXECUTE')
          and not has_function_privilege('authenticated', 'public.retry_ias_void_source_cleanup(uuid, uuid, jsonb, text)', 'EXECUTE')
          and has_function_privilege('service_role', 'public.retry_ias_void_source_cleanup(uuid, uuid, jsonb, text)', 'EXECUTE'),
          'DENY: retry_ias_void_source_cleanup is service_role only (no anon, no authenticated)');
select alike(pg_temp.attempt('b8b8b8b8-0000-4000-8000-0000000000a1', pg_temp.c(1)), '42501:%', 'DENY: a signed-in Manhour manager cannot call it (no ip / actor of its own choosing)');
select alike(pg_temp.attempt('anon', pg_temp.c(1)), '42501:%', 'DENY: anon cannot call it');
select is(pg_temp.vio(1), 'escalated/' || pg_temp.c(1), 'DENY: ... and the refused calls changed nothing');

-- ===== 2. R1-B1: a case that is NOT voided is never detached ==============================================================
select is(pg_temp.retry(pg_temp.c(3)), -1, 'R1-B1 DENY: a LIVE case (just un-voided) is not detached: -1 (not voided; R2-B2: distinct from 0 = nothing linked)');
select is(pg_temp.vio(3), 'escalated/' || pg_temp.c(3), 'R1-B1 DENY: ... its violation is still escalated to it');
select is(pg_temp.audits(pg_temp.c(3)), 0, 'R1-B1 DENY: ... and no audit row is written');
select is(pg_temp.retry('1a81a81a-0000-4000-8000-0000000000ff'), -1, 'a case that does not exist changes nothing: -1');

-- ===== 3. biometric: the escalated row is reset, the audit row is written in the same call ==================================
select is(pg_temp.retry(pg_temp.c(1), pg_temp.ctx('203.0.113.9', 'pgtap-agent/1.0')), 1, 'ALLOW: a voided biometric case with an escalated violation: 1 row changed');
select is(pg_temp.vio(1), 'pending/-', 'ALLOW: ... the violation is pending again, with no link');
select is(pg_temp.audits(pg_temp.c(1)), 1, 'R1-B4: ... exactly one ias_record.void audit row, in the same transaction');
select is((select concat_ws('|', a.actor_id::text, a.actor_role, a.actor_email, a.ip, a.user_agent) from public.audit_log a
            where a.action = 'ias_record.void' and a.resource_id = pg_temp.c(1)),
          'b8b8b8b8-0000-4000-8000-0000000000a1|super_admin|pgtap-ias-retry@pgtap.invalid|203.0.113.9|pgtap-agent/1.0',
          'R1-B4: ... naming the editor, role, lower-cased e-mail, ip and user agent the app sent');
select is((select a.metadata::text from public.audit_log a where a.action = 'ias_record.void' and a.resource_id = pg_temp.c(1)),
          '{"source_type": "biometric_violation", "rows_changed": 1, "cleanup_retry": true}'::jsonb::text,
          'R1-B4: ... with the source type and row count, and no reason when none was given');
select is(pg_temp.retry(pg_temp.c(1)), 0, 'R1-B3: a second retry of the same case changes nothing: 0 rows');
select is(pg_temp.audits(pg_temp.c(1)), 1, 'R1-B3: ... and adds no second audit row');

-- ===== 4. R1-B2: a decided violation keeps its decision ====================================================================
select is(pg_temp.retry(pg_temp.c(2), null, 'duplicate case'), 1, 'R1-B2 ALLOW: a violation exempted after the failed void loses only its link: 1 row');
select is(pg_temp.vio(2), 'exempt/-', 'R1-B2: ... it is still exempt, not pending');
select is((select a.metadata ->> 'reason' from public.audit_log a where a.action = 'ias_record.void' and a.resource_id = pg_temp.c(2)), 'duplicate case',
          'the reason a second void supplied is kept in the audit metadata');

-- ===== 5. single-post source ===============================================================================================
select is(pg_temp.retry(pg_temp.c(4)), 1, 'ALLOW: a voided single-post case: its escalation row is deleted (1 row)');
select is((select count(*)::int from public.single_post_recon_escalations where ias_id = pg_temp.c(4)::uuid), 0, 'ALLOW: ... no escalation points at the case any more');
select is((select a.metadata ->> 'source_type' from public.audit_log a where a.action = 'ias_record.void' and a.resource_id = pg_temp.c(4)), 'single_post_recon',
          'ALLOW: ... and its audit row names the source type');

-- ===== 6. R1-B3: nothing to re-open ========================================================================================
select is(pg_temp.retry(pg_temp.c(5)), 0, 'R1-B3: a voided case with no source: 0 rows');
select is(pg_temp.audits(pg_temp.c(5)), 0, 'R1-B3: ... and no audit row');
select is(pg_temp.retry(pg_temp.c(6)), 0, 'R1-B3: a voided case whose violation was re-filed under a replacement case: 0 rows');
select is(pg_temp.vio(6), 'escalated/' || pg_temp.c(7), 'R1-B3: ... the violation is still escalated to the replacement case');
select is(pg_temp.audits(pg_temp.c(6)), 0, 'R1-B3: ... and no audit row');

-- ===== 7. the audit context ================================================================================================
select alike(pg_temp.attempt('service', pg_temp.c(8), '"not an object"'::jsonb), 'P0001:ias_void_retry_bad_context%', 'DENY: a malformed audit context is refused (P0001)');
select is(pg_temp.vio(8), 'escalated/' || pg_temp.c(8), 'DENY: ... nothing was changed by the refused call');
select is(pg_temp.audits(pg_temp.c(8)), 0, 'DENY: ... and no audit row was written');
select is(pg_temp.retry(pg_temp.c(9), pg_temp.ctx('not-an-ip', repeat('u', 600))), 1, 'a malformed ip and an over-long user agent do not abort the retry');
select is((select coalesce(a.ip, '-') || '|' || length(a.user_agent) from public.audit_log a where a.action = 'ias_record.void' and a.resource_id = pg_temp.c(9)), '-|512',
          'the malformed ip is stored as NULL and the user agent is cut to 512');

-- ===== 8. the failure the function exists for: the retry and its audit row commit or fail together ============================
-- (a failing audit insert rolls the cleanup back: a temporary check constraint refuses the audit row of case 8)
alter table public.audit_log add constraint pgtap_ias_retry_refuse check (resource_id <> '1a81a81a-0000-4000-8000-000000000008') not valid;
select alike(pg_temp.attempt('service', pg_temp.c(8)), '23514:%', 'R1-B4: when the audit insert fails (a row audit_log refuses), the call fails');
alter table public.audit_log drop constraint pgtap_ias_retry_refuse;
select is(pg_temp.vio(8), 'escalated/' || pg_temp.c(8), 'R1-B4: ... and the cleanup is rolled back with it (never a detached source with no audit row)');

-- ===== 9. R2-B3 / R2-B4: who may run it (the actor's Discipline right, tested in the database NOW) ==========================
update public.ias_records set voided_at = now(), voided_by = 'b8b8b8b8-0000-4000-8000-0000000000a1', void_reason = 'pgtap void' where id = pg_temp.c(3)::uuid;  -- case 3 is voided now
select is(pg_temp.attempt('service', pg_temp.c(8), pg_temp.ctx(null, null, 'anonymous'), 'b8b8b8b8-0000-4000-8000-0000000000a2'), 'ok:1', 'R2-B3 ALLOW: an admin with the discipline classification (can edit Discipline) runs it (p_audit says anonymous: a failed app-side profile read)');
select is((select concat_ws('|', a.actor_id::text, a.actor_role) from public.audit_log a where a.action = 'ias_record.void' and a.resource_id = pg_temp.c(8)), 'b8b8b8b8-0000-4000-8000-0000000000a2|admin',
          'R3-B2 / R2-B3 ALLOW: ... the audit row names that editor and the role derived from the profile (admin), not the anonymous p_audit label');
insert into public.admin_section_restrictions (classification, section_key, restricted_action) values ('discipline', 'discipline', 'write') on conflict do nothing;  -- Discipline is read-only now
select alike(pg_temp.attempt('service', pg_temp.c(3), null, 'b8b8b8b8-0000-4000-8000-0000000000a4'), '42501:ias_void_retry_not_discipline_editor%', 'R2-B3 DENY: an admin without the discipline classification is refused (42501)');
select alike(pg_temp.attempt('service', pg_temp.c(3), null, 'b8b8b8b8-0000-4000-8000-0000000000a5'), '42501:ias_void_retry_not_discipline_editor%', 'R2-B3 DENY: a discipline-classified admin whose section is read-only is refused (42501)');
select alike(pg_temp.attempt('service', pg_temp.c(3), null, 'b8b8b8b8-0000-4000-8000-0000000000a6'), '42501:ias_void_retry_not_discipline_editor%', 'R2-B3 DENY: an inactive profile (even a super admin) is refused (42501)');
select alike(pg_temp.attempt('service', pg_temp.c(3), null, 'b8b8b8b8-0000-4000-8000-0000000000ff'), '42501:ias_void_retry_not_discipline_editor%', 'R2-B3 DENY: an actor with no profile is refused (42501)');
select alike(pg_temp.attempt('service', pg_temp.c(3), null, null), 'P0001:ias_void_retry_bad_context%', 'R2-B4 DENY: a missing actor is still refused (P0001)');
select is(pg_temp.vio(3), 'escalated/' || pg_temp.c(3), 'R2-B3 DENY: ... the refused calls changed nothing');
select is(pg_temp.audits(pg_temp.c(3)), 0, 'R2-B3 DENY: ... and wrote no audit row');
select is(pg_temp.attempt('service', pg_temp.c(3), pg_temp.ctx(null, null, 'super_admin'), 'b8b8b8b8-0000-4000-8000-0000000000a3'), 'ok:1',
          'R2-B4 ALLOW: a discipline_officer-only editor is not refused (whatever label p_audit carries)');
select is((select concat_ws('|', a.actor_id::text, a.actor_role) from public.audit_log a where a.action = 'ias_record.void' and a.resource_id = pg_temp.c(3)),
          'b8b8b8b8-0000-4000-8000-0000000000a3|anonymous', 'R2-B4 / R3-B2 ALLOW: ... the audit row names that editor and the derived label anonymous (an allowed audit_log.actor_role)');
select * from finish();
rollback;
