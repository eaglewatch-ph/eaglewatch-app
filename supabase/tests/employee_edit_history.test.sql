-- Employee edit history (#2746, PR 1): public.employee_edit_history + the AFTER triggers on public.employees
-- (20270121103700_employee_edit_history.sql). Executed as the REAL roles (`set local role` + request.jwt.claims). Run by `supabase test db`.
--
-- Named failures this catches:
--   * a session role regains read of the table (closed employees columns, e.g. rate / address, would be exposed to any login) or any API role
--     regains a write verb (a forgeable / erasable trail), or the identity sequence / trigger functions open to an API role;
--   * the SECURITY DEFINER append fails under a real session (an HR save would abort), the actor is wrong / missing, a government-ID or bank
--     value leaks into `changes`, or a real change is dropped at capture (training stamps) / a refused save leaves a row;
--   * the actor trust order breaks: a forged x-ew-actor header trusted under a session, a malformed claim / header / sub aborting an employees
--     write (the 22P02 class of #2830 / #2910), a stale actor leaking into the next write, an impersonator not recorded;
--   * a later PR adds an employees column without classifying it (value / withheld / generated), or `changed_at` falls back to now().
-- Synthetic fixtures only; everything rolls back.
begin;
create extension if not exists pgtap with schema extensions;
select plan(84);

insert into auth.users (id, email, aud, role) values
  ('e17e17e1-0000-4000-8000-0000000000a1', 'pgtap-eh-hr@pgtap.invalid', 'authenticated', 'authenticated'),
  ('e17e17e1-0000-4000-8000-0000000000a2', 'pgtap-eh-super@pgtap.invalid', 'authenticated', 'authenticated'),
  ('e17e17e1-0000-4000-8000-0000000000a3', 'pgtap-eh-acct@pgtap.invalid', 'authenticated', 'authenticated');
update public.profiles set roles = array['super_admin', 'admin'], status = 'active' where id in ('e17e17e1-0000-4000-8000-0000000000a1', 'e17e17e1-0000-4000-8000-0000000000a2');

insert into public.employees (id, employee_type, status, first_name, last_name) values
  ('e17e17e1-0000-4000-8000-0000000000b1', 'guard', 'on_duty', 'pgtap', 'ehone'),
  ('e17e17e1-0000-4000-8000-0000000000b2', 'guard', 'on_duty', 'pgtap', 'ehtwo');
-- the two INSERTs above ran as postgres with no claims: baseline rows exist already; clear them so counts below are exact
delete from public.employee_edit_history;

create function pg_temp.n(emp text) returns int language sql as $$ select count(*)::int from public.employee_edit_history where employee_id = emp::uuid $$;
-- newest row of an employee as jsonb
create function pg_temp.last(emp text) returns jsonb language sql as
  $$ select to_jsonb(h) from (select * from public.employee_edit_history where employee_id = emp::uuid order by id desc limit 1) h $$;
-- Runs one statement as an actor kind in its own sub-transaction: 'anon' | 'service' | a user id (authenticated). Returns 'ok:<rows>' or '<sqlstate>:<message>'.
create function pg_temp.attempt(actor text, stmt text) returns text language plpgsql as $f$
declare n bigint;
begin
  if actor = 'anon' then
    set local role anon;
    perform set_config('request.jwt.claims', '{"role":"anon"}', true);
  elsif actor = 'service' then
    set local role service_role;
    perform set_config('request.jwt.claims', '{"role":"service_role"}', true);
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
end
$f$;

-- ---- A. privileges: deny + allow ---------------------------------------------------------------------------------------------
select is(left(pg_temp.attempt('e17e17e1-0000-4000-8000-0000000000a2', 'select * from public.employee_edit_history'), 55), '42501:permission denied for table employee_edit_history',
  'A1. an active super_admin SESSION cannot read the table (a session read would expose closed employees columns)');
select is(left(pg_temp.attempt('anon', 'select * from public.employee_edit_history'), 55), '42501:permission denied for table employee_edit_history', 'A2. anon cannot read it (leftover anon grant)');
select is(left(pg_temp.attempt('e17e17e1-0000-4000-8000-0000000000a2', $$insert into public.employee_edit_history (employee_id, op, actor_source, bookkeeping) values ('e17e17e1-0000-4000-8000-0000000000b1', 'update', 'system', false)$$), 16), '42501:permission', 'A3. an authenticated session cannot INSERT (forged entry)');
select is(left(pg_temp.attempt('e17e17e1-0000-4000-8000-0000000000a2', $$update public.employee_edit_history set changes = '{}'$$), 16), '42501:permission', 'A4. an authenticated session cannot UPDATE (rewritten entry)');
select is(left(pg_temp.attempt('e17e17e1-0000-4000-8000-0000000000a2', 'delete from public.employee_edit_history'), 16), '42501:permission', 'A5. an authenticated session cannot DELETE (erased trail)');
select is(left(pg_temp.attempt('service', $$insert into public.employee_edit_history (employee_id, op, actor_source, bookkeeping) values ('e17e17e1-0000-4000-8000-0000000000b1', 'update', 'system', false)$$), 16), '42501:permission', 'A6. service_role cannot INSERT (the API key must not forge a trail)');
select is(left(pg_temp.attempt('service', $$update public.employee_edit_history set changes = '{}'$$), 16), '42501:permission', 'A7. service_role cannot UPDATE');
select is(left(pg_temp.attempt('service', 'delete from public.employee_edit_history'), 16), '42501:permission', 'A8. service_role cannot DELETE');
select is(left(pg_temp.attempt('service', 'truncate public.employee_edit_history'), 16), '42501:permission', 'A9. service_role cannot TRUNCATE (not RLS-gated, so the grant is the only guard)');
select is(pg_temp.attempt('service', 'select * from public.employee_edit_history'), 'ok:0', 'A10. ALLOW: service_role can SELECT (the PR 2 reader path)');
select ok(not has_sequence_privilege('service_role', 'public.employee_edit_history_id_seq', 'USAGE') and not has_sequence_privilege('authenticated', 'public.employee_edit_history_id_seq', 'USAGE')
          and not has_sequence_privilege('anon', 'public.employee_edit_history_id_seq', 'USAGE'), 'A11. no API role can use the identity sequence (default privileges would grant service_role)');
select ok(not has_function_privilege('service_role', 'public.employees_edit_history_log()', 'EXECUTE') and not has_function_privilege('authenticated', 'public.employees_edit_history_log()', 'EXECUTE')
          and not has_function_privilege('anon', 'public.employees_edit_history_log()', 'EXECUTE')
          and not has_function_privilege('service_role', 'public.employees_edit_history_columns()', 'EXECUTE') and not has_function_privilege('authenticated', 'public.employees_edit_history_columns()', 'EXECUTE'),
  'A12. neither history function is executable by an API role');
select ok((select relrowsecurity from pg_class where oid = 'public.employee_edit_history'::regclass) and not exists (select 1 from pg_policy where polrelid = 'public.employee_edit_history'::regclass),
  'A13. RLS on with no policy');

-- ---- B. an HR session save appends (allow) + the trigger shape ----------------------------------------------------------------
select is(pg_temp.attempt('e17e17e1-0000-4000-8000-0000000000a1', $$update public.employees set area = 'North' where id = 'e17e17e1-0000-4000-8000-0000000000b1'$$), 'ok:1',
  'B1. ALLOW: an authenticated HR session update still commits (the SECURITY DEFINER append works under a session)');
select is(pg_temp.n('e17e17e1-0000-4000-8000-0000000000b1'), 1, 'B2. and exactly one history row was written');
select is(pg_temp.last('e17e17e1-0000-4000-8000-0000000000b1') ->> 'actor_id', 'e17e17e1-0000-4000-8000-0000000000a1', 'B3. the row carries the session uid (wrong / no actor)');
select is(pg_temp.last('e17e17e1-0000-4000-8000-0000000000b1') ->> 'actor_source', 'session', 'B4. actor_source = session');
select is(pg_temp.last('e17e17e1-0000-4000-8000-0000000000b1') -> 'changes', '{"area": {"old": null, "new": "North"}}'::jsonb, 'B5. changes holds the field old -> new, nothing else');
select is(pg_temp.last('e17e17e1-0000-4000-8000-0000000000b1') ->> 'bookkeeping', 'false', 'B6. F-1: a real edit is not bookkeeping');
select is((select count(*)::int from pg_trigger where tgrelid = 'public.employees'::regclass and tgname like 'a0_employees_edit_history%' and tgenabled = 'O'
            and pg_get_triggerdef(oid) !~ ' WHEN '), 2, 'B7. F-5: both triggers exist, enabled, with NO WHEN clause (a future json/point column must not abort every UPDATE)');
select is(pg_temp.attempt('e17e17e1-0000-4000-8000-0000000000a1', $$update public.employees set area = 'North' where id = 'e17e17e1-0000-4000-8000-0000000000b1'$$), 'ok:1', 'B8. a no-op update commits');
select is(pg_temp.n('e17e17e1-0000-4000-8000-0000000000b1'), 1, 'B9. F-5: and writes no history row (the empty diff returns early)');
select ok(exists (select 1 from pg_indexes where indexname = 'employee_edit_history_employee_visible_idx' and indexdef ~ 'WHERE \(NOT bookkeeping\)')
          and exists (select 1 from pg_indexes where indexname = 'employee_edit_history_employee_idx'), 'B10. F-1: both ordering indexes exist, one partial on NOT bookkeeping');

-- ---- C. withheld values: every sensitive column stores exactly {"withheld": true}, never a value -------------------------------
create function pg_temp.wh(col text, val text) returns jsonb language plpgsql as $f$
declare r jsonb;
begin
  execute format('update public.employees set %I = %s where id = %L', col, val, 'e17e17e1-0000-4000-8000-0000000000b2');
  select changes -> col into r from public.employee_edit_history where employee_id = 'e17e17e1-0000-4000-8000-0000000000b2' order by id desc limit 1;
  return r;
end
$f$;
select is(pg_temp.wh('sss_number', $$'PGTAP-SENTINEL-SSS'$$), '{"withheld": true}'::jsonb, 'C1. sss_number: only "withheld" (no old / new)');
select is(pg_temp.wh('bir_tin', $$'PGTAP-SENTINEL-TIN'$$), '{"withheld": true}'::jsonb, 'C2. bir_tin');
select is(pg_temp.wh('philhealth_prn', $$'PGTAP-SENTINEL-PHIL'$$), '{"withheld": true}'::jsonb, 'C3. philhealth_prn');
select is(pg_temp.wh('hdmf_id', $$'PGTAP-SENTINEL-HDMF'$$), '{"withheld": true}'::jsonb, 'C4. hdmf_id');
select is(pg_temp.wh('gss_number', $$'PGTAP-SENTINEL-GSS'$$), '{"withheld": true}'::jsonb, 'C5. gss_number');
select is(pg_temp.wh('license_task_number', $$'PGTAP-SENTINEL-LTN'$$), '{"withheld": true}'::jsonb, 'C6. license_task_number');
select is(pg_temp.wh('atm_number', $$'PGTAP-SENTINEL-ATM'$$), '{"withheld": true}'::jsonb, 'C7. atm_number');
select is(pg_temp.wh('atm_card_number', $$'PGTAP-SENTINEL-CARD'$$), '{"withheld": true}'::jsonb, 'C8. atm_card_number');
select is(pg_temp.wh('atm_bank_name', $$'PGTAP-SENTINEL-BANK'$$), '{"withheld": true}'::jsonb, 'C9. atm_bank_name');
select is(pg_temp.wh('with_atm', 'true'), '{"withheld": true}'::jsonb, 'C10. with_atm (checked by exact JSON equality only: a "true" text search would false-fail)');
select is(pg_temp.wh('rate', '1234'), '{"withheld": true}'::jsonb, 'C11. F-4: rate (no HR screen shows it) is withheld too');
select ok(not exists (select 1 from public.employee_edit_history where employee_id = 'e17e17e1-0000-4000-8000-0000000000b2' and changes::text like '%SENTINEL%'),
  'C12. no sentinel value appears anywhere in changes::text (PII copy)');

-- ---- D. bookkeeping flag + capture --------------------------------------------------------------------------------------------
select is(pg_temp.n('e17e17e1-0000-4000-8000-0000000000b2'), 11, 'D0. fixture: 11 rows so far on employee 2 (one per withheld update)');
update public.employees set training_enrollment_synced_at = '2027-02-01 00:00:00+00' where id = 'e17e17e1-0000-4000-8000-0000000000b2';
select is(pg_temp.n('e17e17e1-0000-4000-8000-0000000000b2'), 12, 'D1. an update of ONLY training_enrollment_synced_at writes a row (no capture-time dropping of a real change)');
select is(pg_temp.last('e17e17e1-0000-4000-8000-0000000000b2') ->> 'bookkeeping', 'true', 'D2. F-1: and that row is flagged bookkeeping');
update public.employees set training_enrollment_synced_at = '2027-02-02 00:00:00+00', area = 'South' where id = 'e17e17e1-0000-4000-8000-0000000000b2';
select is(pg_temp.last('e17e17e1-0000-4000-8000-0000000000b2') ->> 'bookkeeping', 'false', 'D3. F-1: a stamp mixed with a real field is NOT bookkeeping (the header would skip a real edit)');

-- ---- E. a refused save leaves nothing -----------------------------------------------------------------------------------------
select is(pg_temp.n('e17e17e1-0000-4000-8000-0000000000b1'), 1, 'E0. fixture: employee 1 has 1 row');
select throws_ok($$update public.employees set links_version = links_version + 5, area = 'Refused' where id = 'e17e17e1-0000-4000-8000-0000000000b1'$$, 'P0001', 'employee_links_changed',
  'E1. a stale links_version save is refused (employee_links_changed)');
select is(pg_temp.n('e17e17e1-0000-4000-8000-0000000000b1'), 1, 'E2. and the refused save wrote 0 history rows (AFTER trigger sees only committed-to-be rows)');

-- ---- F. actor sources ---------------------------------------------------------------------------------------------------------
select set_config('request.jwt.claims', '', true);
select set_config('request.jwt.claim.sub', '', true);
update public.employees set area = 'Sys' where id = 'e17e17e1-0000-4000-8000-0000000000b1';
select is(pg_temp.last('e17e17e1-0000-4000-8000-0000000000b1') ->> 'actor_source', 'system', 'F1. no claims -> system');
select is(pg_temp.last('e17e17e1-0000-4000-8000-0000000000b1') ->> 'actor_id', null, 'F2. system has no actor');
select is(pg_temp.attempt('service', $$update public.employees set area = 'Svc' where id = 'e17e17e1-0000-4000-8000-0000000000b1'$$), 'ok:1', 'F3. a service-role update commits');
select is(pg_temp.last('e17e17e1-0000-4000-8000-0000000000b1') ->> 'actor_source', 'service_role', 'F4. service-role claims, no header -> service_role');
select is(pg_temp.last('e17e17e1-0000-4000-8000-0000000000b1') ->> 'actor_id', null, 'F5. with no actor');
select set_config('ew.actor', 'e17e17e1-0000-4000-8000-0000000000a2', true);
update public.employees set area = 'Wrap' where id = 'e17e17e1-0000-4000-8000-0000000000b1';
select is(pg_temp.last('e17e17e1-0000-4000-8000-0000000000b1') ->> 'actor_source' || ':' || (pg_temp.last('e17e17e1-0000-4000-8000-0000000000b1') ->> 'actor_id'), 'ew_actor:e17e17e1-0000-4000-8000-0000000000a2',
  'F6. ew.actor set by a SQL wrapper -> that uid, ew_actor');
select set_config('ew.actor', '', true);

-- ---- G. header actor: verified service role only -------------------------------------------------------------------------------
create function pg_temp.hdr(role_name text, claims text, headers text, stmt text) returns text language plpgsql as $f$
begin
  execute format('set local role %I', role_name);
  perform set_config('request.jwt.claims', claims, true);
  perform set_config('request.headers', headers, true);
  begin
    execute stmt;
    reset role;
    return 'ok';
  exception when others then
    reset role;
    return sqlstate || ':' || sqlerrm;
  end;
end
$f$;
select is(pg_temp.hdr('service_role', '{"role":"service_role"}', '{"x-ew-actor":"e17e17e1-0000-4000-8000-0000000000a2"}', $$update public.employees set area = 'Hdr' where id = 'e17e17e1-0000-4000-8000-0000000000b1'$$), 'ok',
  'G1. a direct service-role update with the header commits');
select is(pg_temp.last('e17e17e1-0000-4000-8000-0000000000b1') ->> 'actor_source' || ':' || (pg_temp.last('e17e17e1-0000-4000-8000-0000000000b1') ->> 'actor_id'), 'service_header:e17e17e1-0000-4000-8000-0000000000a2',
  'G2. F-2: verified service role + x-ew-actor -> that uid, service_header');
select is(pg_temp.hdr('authenticated', '{"sub":"e17e17e1-0000-4000-8000-0000000000a1","role":"authenticated"}', '{"x-ew-actor":"e17e17e1-0000-4000-8000-0000000000a2"}',
  $$update public.employees set area = 'Forge' where id = 'e17e17e1-0000-4000-8000-0000000000b1'$$), 'ok', 'G3. the same header under a session commits');
select is(pg_temp.last('e17e17e1-0000-4000-8000-0000000000b1') ->> 'actor_source' || ':' || (pg_temp.last('e17e17e1-0000-4000-8000-0000000000b1') ->> 'actor_id'), 'session:e17e17e1-0000-4000-8000-0000000000a1',
  'G4. ...and is IGNORED (the session uid wins; a forged header is not trusted)');
select is(pg_temp.hdr('postgres', '{"role":"authenticated"}', '{"x-ew-actor":"e17e17e1-0000-4000-8000-0000000000a2"}', $$update public.employees set area = 'Forge2' where id = 'e17e17e1-0000-4000-8000-0000000000b1'$$), 'ok', 'G5. a session without a sub plus the header commits');
select is(pg_temp.last('e17e17e1-0000-4000-8000-0000000000b1') ->> 'actor_source', 'system', 'G6. ...and the header is not trusted there either (system)');
select is(pg_temp.hdr('service_role', '{"role":"service_role"}', '{"x-ew-actor":"nope"}', $$update public.employees set area = 'Bad' where id = 'e17e17e1-0000-4000-8000-0000000000b1'$$), 'ok', 'G7. F-7: a non-uuid header commits (no 22P02)');
select is(pg_temp.last('e17e17e1-0000-4000-8000-0000000000b1') ->> 'actor_source' || ':' || coalesce(pg_temp.last('e17e17e1-0000-4000-8000-0000000000b1') ->> 'actor_id', 'null'), 'service_role:null', 'G8. ...recorded as service_role, no actor');
select is(pg_temp.hdr('service_role', '{"role":"service_role"}', '', $$update public.employees set area = 'Empty' where id = 'e17e17e1-0000-4000-8000-0000000000b1'$$), 'ok', 'G9. F-7: request.headers = empty text commits');
select is(pg_temp.hdr('service_role', '{"role":"service_role"}', 'not json', $$update public.employees set area = 'Junk' where id = 'e17e17e1-0000-4000-8000-0000000000b1'$$), 'ok', 'G10. F-7: request.headers that is not JSON commits');
select is(pg_temp.hdr('service_role', '', '', $$update public.employees set area = 'NoClaims' where id = 'e17e17e1-0000-4000-8000-0000000000b1'$$), 'ok', 'G11. F-7: request.jwt.claims = empty text commits');
select is(pg_temp.hdr('service_role', 'garbage{', '', $$update public.employees set area = 'JunkClaims' where id = 'e17e17e1-0000-4000-8000-0000000000b1'$$), 'ok', 'G12. F-7: request.jwt.claims that is not JSON commits');
-- an escaped NUL in the header is valid json but not representable as text: parsed as jsonb it is refused up front, so the write commits as a bare service role
select is(pg_temp.hdr('service_role', '{"role":"service_role"}', '{"x-ew-actor":"e17e17e1-0000-4000-8000-0000000000a2\u0000"}', $$update public.employees set area = 'Nul' where id = 'e17e17e1-0000-4000-8000-0000000000b1'$$), 'ok', 'G15. an escaped-NUL header value commits (no 22P05)');
select is(pg_temp.last('e17e17e1-0000-4000-8000-0000000000b1') ->> 'actor_source' || ':' || coalesce(pg_temp.last('e17e17e1-0000-4000-8000-0000000000b1') ->> 'actor_id', 'null'), 'service_role:null', 'G16. ...and falls back to service_role, no actor');
-- the service-role path of an impersonated session carries BOTH identities: x-ew-actor (the target) + x-ew-impersonator (the super admin)
select is(pg_temp.hdr('service_role', '{"role":"service_role"}', '{"x-ew-actor":"e17e17e1-0000-4000-8000-0000000000a1","x-ew-impersonator":"e17e17e1-0000-4000-8000-0000000000a2"}', $$update public.employees set area = 'Both' where id = 'e17e17e1-0000-4000-8000-0000000000b1'$$), 'ok', 'G17. service role + x-ew-actor + x-ew-impersonator commits');
select is(pg_temp.last('e17e17e1-0000-4000-8000-0000000000b1') ->> 'actor_source' || ':' || (pg_temp.last('e17e17e1-0000-4000-8000-0000000000b1') ->> 'actor_id') || ':' || (pg_temp.last('e17e17e1-0000-4000-8000-0000000000b1') ->> 'impersonator_id'),
  'service_header:e17e17e1-0000-4000-8000-0000000000a1:e17e17e1-0000-4000-8000-0000000000a2', 'G18. both identities recorded: actor = the target, impersonator_id = the super admin');
select is(pg_temp.hdr('authenticated', '{"sub":"e17e17e1-0000-4000-8000-0000000000a1","role":"authenticated"}', '{"x-ew-impersonator":"e17e17e1-0000-4000-8000-0000000000a2"}', $$update public.employees set area = 'ForgeImp' where id = 'e17e17e1-0000-4000-8000-0000000000b1'$$) || ':' || coalesce(pg_temp.last('e17e17e1-0000-4000-8000-0000000000b1') ->> 'impersonator_id', 'null'),
  'ok:null', 'G19. the impersonator header is IGNORED under a session (a forged header cannot name an impersonator)');

-- F-10: a following write in the SAME transaction after the setting is reset records no stale actor
select set_config('request.headers', '', true);
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select is(pg_temp.hdr('service_role', '{"role":"service_role"}', '', $$update public.employees set area = 'After' where id = 'e17e17e1-0000-4000-8000-0000000000b1'$$), 'ok', 'G13. F-10: a following write with the header reset commits');
select is(pg_temp.last('e17e17e1-0000-4000-8000-0000000000b1') ->> 'actor_source' || ':' || coalesce(pg_temp.last('e17e17e1-0000-4000-8000-0000000000b1') ->> 'actor_id', 'null'), 'service_role:null',
  'G14. F-10: and carries no stale actor (service_role / NULL)');

-- ---- H. impersonation, bad sub, insert / delete, ordering, drift -------------------------------------------------------------
select is(pg_temp.hdr('authenticated', '{"sub":"e17e17e1-0000-4000-8000-0000000000a1","role":"authenticated","ew_impersonator":"e17e17e1-0000-4000-8000-0000000000a2"}', '',
  $$update public.employees set area = 'Imp' where id = 'e17e17e1-0000-4000-8000-0000000000b1'$$), 'ok', 'H1. an impersonated session update commits');
select is(pg_temp.last('e17e17e1-0000-4000-8000-0000000000b1') ->> 'actor_id' || ':' || (pg_temp.last('e17e17e1-0000-4000-8000-0000000000b1') ->> 'impersonator_id'),
  'e17e17e1-0000-4000-8000-0000000000a1:e17e17e1-0000-4000-8000-0000000000a2', 'H2. F-3: actor = the target, impersonator_id = the super admin behind it');

insert into public.employees (id, employee_type, status, first_name, last_name, sss_number) values ('e17e17e1-0000-4000-8000-0000000000b3', 'guard', 'on_duty', 'pgtap', 'ehthree', 'PGTAP-SENTINEL-INS');
select is(pg_temp.last('e17e17e1-0000-4000-8000-0000000000b3') ->> 'op', 'insert', 'H3. an INSERT writes one history row (op insert)');
select is(pg_temp.last('e17e17e1-0000-4000-8000-0000000000b3') -> 'changes' -> 'last_name', '{"new": "ehthree"}'::jsonb, 'H4. with the initial value as new only');
select is(pg_temp.last('e17e17e1-0000-4000-8000-0000000000b3') -> 'changes' -> 'sss_number', '{"withheld": true}'::jsonb, 'H5. and the withheld rule applies to an inserted sensitive value');
select ok(not (pg_temp.last('e17e17e1-0000-4000-8000-0000000000b3') -> 'changes' ? 'middle_name'), 'H6. null initial fields are not recorded');
delete from public.employees where id = 'e17e17e1-0000-4000-8000-0000000000b3';
select is(pg_temp.last('e17e17e1-0000-4000-8000-0000000000b3') ->> 'op', 'delete', 'H7. a DELETE writes one history row (op delete)');
select is(pg_temp.last('e17e17e1-0000-4000-8000-0000000000b3') -> 'changes' -> 'last_name', '{"old": "ehthree"}'::jsonb, 'H8. with the final value as old only');
select is(pg_temp.last('e17e17e1-0000-4000-8000-0000000000b3') -> 'changes' -> 'sss_number', '{"withheld": true}'::jsonb, 'H9. and the withheld rule applies to a deleted sensitive value');

-- changed_at is the write instant (clock_timestamp), not the transaction start
select pg_sleep(0.05);
create temp table eh_bound as select clock_timestamp() as t;
update public.employees set area = 'Late' where id = 'e17e17e1-0000-4000-8000-0000000000b1';
select ok((pg_temp.last('e17e17e1-0000-4000-8000-0000000000b1') ->> 'changed_at')::timestamptz >= (select t from eh_bound), 'H10. changed_at >= a clock_timestamp() taken inside the open transaction (a regression to now() would fail)');

-- F-6: drift. The three sets partition the live employees columns exactly.
select is((select array_agg(a.attname::text order by a.attname) from pg_attribute a where a.attrelid = 'public.employees'::regclass and a.attnum > 0 and not a.attisdropped),
  (select array_agg(x order by x) from public.employees_edit_history_columns() c, unnest(c.value_cols || c.withheld_cols || c.generated_cols) x),
  'H11. F-6: value + withheld + generated = the live employees columns (a column added without classifying it fails HERE, in its own PR)');
select is((select count(*)::int from public.employees_edit_history_columns() c, unnest(c.value_cols || c.withheld_cols || c.generated_cols) x),
  (select count(distinct x)::int from public.employees_edit_history_columns() c, unnest(c.value_cols || c.withheld_cols || c.generated_cols) x), 'H12. F-6: the three sets are pairwise disjoint (no column in two sets)');
select is((select count(*)::int from public.employees_edit_history_columns() c, unnest(c.withheld_cols) x where x in ('sss_number','bir_tin','philhealth_prn','hdmf_id','gss_number','license_task_number','atm_number','atm_card_number','atm_bank_name','with_atm')),
  10, 'H13. all ten government-ID / bank columns are in the withheld set');

-- ---- I. RPC paths: the doc201 import through the header, the link RPC through its own p_actor_id rewrite -----------------------------
insert into public.doc201_import_batches (id, status, commit_plan, commit_started_at) values ('e17e17e1-0000-4000-c000-000000000001', 'preview', '{}'::jsonb, '2027-02-01 10:00:00+00');
select is(pg_temp.hdr('service_role', '{"role":"service_role"}', '{"x-ew-actor":"e17e17e1-0000-4000-8000-0000000000a2"}',
  $$select public.doc201_apply_import_writes(jsonb_build_object('batchId', 'e17e17e1-0000-4000-c000-000000000001'::uuid, 'claimedAt', '2027-02-01 10:00:00+00'::timestamptz, 'userId', 'e17e17e1-0000-4000-8000-0000000000a2'::uuid,
    'licenseWrites', jsonb_build_array(jsonb_build_object('employeeId', 'e17e17e1-0000-4000-8000-0000000000b1', 'expiry', '2031-03-01'))))$$), 'ok',
  'I1. the doc201 import RPC, called by the service role with the header, commits');
select is(pg_temp.last('e17e17e1-0000-4000-8000-0000000000b1') ->> 'actor_source' || ':' || (pg_temp.last('e17e17e1-0000-4000-8000-0000000000b1') ->> 'actor_id') || ':' || ((pg_temp.last('e17e17e1-0000-4000-8000-0000000000b1') -> 'changes') ? 'license_expiry_date')::text,
  'service_header:e17e17e1-0000-4000-8000-0000000000a2:true', 'I2. F-2: the RPC employees write is recorded as service_header + the editor (the header reaches RPCs in the same transaction)');

select set_config('request.headers', '', true);
select set_config('request.jwt.claims', '', true);
update public.profiles set status = 'pending', roles = array['guard'] where id = 'e17e17e1-0000-4000-8000-0000000000a3';
create temp table eh_link as
  select public.link_account_to_employee('e17e17e1-0000-4000-8000-0000000000a2', 'e17e17e1-0000-4000-8000-0000000000a3', 'e17e17e1-0000-4000-8000-0000000000b2', 'primary', array['guard'], '{}'::jsonb,
    (select jsonb_build_object('profile_status', p.status, 'profile_roles', to_jsonb(p.roles), 'employee_status', e.status, 'employee_type', e.employee_type, 'position', e.position, 'user_id', e.user_id,
        'linked_user_ids', to_jsonb(e.linked_user_ids), 'holder_ids', '[]'::jsonb, 'guard_code', e.guard_code)
       from public.profiles p, public.employees e where p.id = 'e17e17e1-0000-4000-8000-0000000000a3' and e.id = 'e17e17e1-0000-4000-8000-0000000000b2')) as r;
select is((select r ->> 'status' from eh_link), 'ok','I3. fixture: the link RPC linked the account');
select is(pg_temp.last('e17e17e1-0000-4000-8000-0000000000b2') ->> 'actor_source' || ':' || (pg_temp.last('e17e17e1-0000-4000-8000-0000000000b2') ->> 'actor_id') || ':' || ((pg_temp.last('e17e17e1-0000-4000-8000-0000000000b2') -> 'changes') ? 'user_id')::text,
  'session:e17e17e1-0000-4000-8000-0000000000a2:true', 'I4. F-11: the link RPC rewrites sub to p_actor_id, so it records session + that admin by design');

select * from finish();
rollback;
