-- Proof for migration 20261115100000 (doc201_license_changes): the append-only log of every employees.license_expiry_date transition, the
-- statement-scoped writer label of the four licence writers, and the one-off copy of the doc201_license_versions ledger.
-- (The manual hand-save proof against the licence the editor saw is proven through the real RPC in doc201_license_versions.test.sql, section Q.)
-- Run by `supabase test db`; everything rolls back, synthetic fixtures only (.invalid addresses, fixed UUIDs).
--
-- Under test:
--   S  structure: RLS on, ONE select policy gated on is_admin_tier (never the literal admin array) and equal to the ledger's, no session
--      write grants, service_role SELECT only, no sequence grant, FK ON DELETE CASCADE, writer CHECK, trigger definitions, functions closed
--      to anon / authenticated, DEFINER recorder with a pinned search_path, doc201_scan_history id sequence cache 1 (R-2 relies on it),
--      proconfig of the four writers UNCHANGED (the label is statement-scoped, never a function SET).
--   W  recorder: a raw UPDATE is 'other'; each of the four RPCs labels itself and a raw UPDATE right after (same transaction) is 'other'
--      again (no leak); a no-op RPC and an RPC raising inside a caller's EXCEPTION block leave no label behind; clearing logs new_expiry
--      NULL; same token + new date logs; a token-only change, a same-date UPDATE and an unrelated edit log nothing; INSERT with / without a
--      date; INSERT ... ON CONFLICT DO UPDATE changing the date logs one row; one UPDATE of 300 dates keeps changed_at = recorded_at
--      on every row (#2134, migration 20261204100001).
--   G  guard: UPDATE and TRUNCATE are refused, DELETE is left to the FK cascade (and refused for sessions).
--   R  RLS under REAL roles: guard themself, another guard, supervisor, admin tier, plain sa, anon; sessions cannot write; a session's
--      direct licence edit is still logged ('other', the recorder is SECURITY DEFINER).
--   C  the ledger copy: one row per ledger row, source -> writer, conflicted carried, old_* NULL, changed_at = ledger recorded_at.
begin;
create extension if not exists pgtap with schema extensions;
select plan(87);

-- ---- fixtures, created as the privileged connection ------------------------------------------------------------------
insert into auth.users (id, email, aud, role) values
  ('d0c23200-0000-4000-b000-000000000001', 'pgtap-lc-admin@pgtap.invalid', 'authenticated', 'authenticated'),
  ('d0c23200-0000-4000-b000-000000000002', 'pgtap-lc-sup@pgtap.invalid', 'authenticated', 'authenticated'),
  ('d0c23200-0000-4000-b000-000000000003', 'pgtap-lc-g1@pgtap.invalid', 'authenticated', 'authenticated'),
  ('d0c23200-0000-4000-b000-000000000004', 'pgtap-lc-g2@pgtap.invalid', 'authenticated', 'authenticated'),
  ('d0c23200-0000-4000-b000-000000000005', 'pgtap-lc-sa@pgtap.invalid', 'authenticated', 'authenticated');
update public.profiles set roles = array['admin'], status = 'active', full_name = 'LC Admin' where id = 'd0c23200-0000-4000-b000-000000000001';
update public.profiles set roles = array['supervisor'], status = 'active', full_name = 'LC Sup' where id = 'd0c23200-0000-4000-b000-000000000002';
update public.profiles set roles = array['guard'], status = 'active', full_name = 'LC G1' where id = 'd0c23200-0000-4000-b000-000000000003';
update public.profiles set roles = array['guard'], status = 'active', full_name = 'LC G2' where id = 'd0c23200-0000-4000-b000-000000000004';
update public.profiles set roles = array['sa'], status = 'active', full_name = 'LC SA' where id = 'd0c23200-0000-4000-b000-000000000005';

insert into public.clients (id, name) values ('d0c23200-0000-4000-8000-0000000000d1', 'pgTAP LC Client');
insert into public.detachments (id, name, area, city, client_id, start_date)
values ('d0c23200-0000-4000-8000-000000000001', 'pgTAP LC D1', 'NCR', 'Pgtap City', 'd0c23200-0000-4000-8000-0000000000d1', '2025-01-01');

create function pg_temp.eid(n int) returns uuid language sql immutable as
  $$ select ('d0c23200-0000-4000-9000-' || lpad(to_hex(n), 12, '0'))::uuid $$;
create function pg_temp.tl() returns uuid language sql stable as $$ select id from public.document_types where key = 'security_license' $$;
create function pg_temp.usr() returns uuid language sql immutable as $$ select 'd0c23200-0000-4000-b000-000000000001'::uuid $$;
create function pg_temp.lgen(n int) returns uuid language sql stable as $$ select license_generation from public.employees where id = pg_temp.eid(n) $$;
create function pg_temp.rid(n int) returns uuid language sql stable as
  $$ select id from public.employee_document_records where employee_id = pg_temp.eid(n) and document_type_id = pg_temp.tl() $$;
-- the log of one employee, oldest first: "writer:old>new" ('-' = NULL)
create function pg_temp.lc(n int) returns text language sql stable as $$
  select coalesce(string_agg(writer || ':' || coalesce(old_expiry::text, '-') || '>' || coalesce(new_expiry::text, '-'), ' | ' order by id), '')
    from public.doc201_license_changes where employee_id = pg_temp.eid(n) $$;
create function pg_temp.lcn(n int) returns bigint language sql stable as
  $$ select count(*) from public.doc201_license_changes where employee_id = pg_temp.eid(n) $$;
create function pg_temp.lastw(n int) returns text language sql stable as
  $$ select writer from public.doc201_license_changes where employee_id = pg_temp.eid(n) order by id desc limit 1 $$;
-- the label setting as the next statement of the SAME transaction sees it: NULL / '' = nothing set
create function pg_temp.label() returns text language sql stable as $$ select coalesce(current_setting('doc201.license_writer', true), '') $$;
-- the submission as the app leaves it when it applies: claimed (approved, this attempt's claim_id); doc201_apply_renewal requires and consumes it (20270108100500)
create function pg_temp.clm(emp int, typ uuid, expiry date) returns jsonb language sql as $$
  insert into public.doc201_renewal_submissions (employee_id, document_type_id, proposed_expiry, file_path, submitted_by, status, approved_expiry, decided_by, claim_id)
  values (pg_temp.eid(emp), typ, '2030-01-01', 'pgtap-lc/' || gen_random_uuid(), pg_temp.usr(), 'approved', expiry, pg_temp.usr(), gen_random_uuid())
  returning jsonb_build_object('submission_id', id, 'claim_id', claim_id, 'claim_expiry', approved_expiry) $$;
create function pg_temp.ren(emp int, typ uuid, expiry date, old date) returns jsonb language sql as $$
  select jsonb_build_object('employee_id', pg_temp.eid(emp), 'document_type_id', typ,
    'expiry_date', expiry, 'document_number', 'N-R', 'file_path', 'p/x', 'file_name', 'x', 'file_size', 1, 'mime_type', 'image/png',
    'reminded_thresholds', '[]'::jsonb, 'updated_by', pg_temp.usr(), 'is_lesc', true, 'event_kind', 'renewed',
    'old_expiry', old, 'new_expiry', expiry) || pg_temp.clm(emp, typ, expiry)
$$;
-- a hand save of the Security License record that syncs the licence (update, record expiry changes, prev_license given)
create function pg_temp.mrw_sync(n int, prev_expiry date, new_expiry date) returns jsonb language sql as $$
  select public.doc201_manual_record_write(
    jsonb_build_object('op', 'update', 'doc201_type_ids', '[]'::jsonb, 'employee_id', pg_temp.eid(n), 'id', pg_temp.rid(n), 'reset_reminders', false,
      'prev', jsonb_build_object('employee_id', pg_temp.eid(n), 'document_type_id', pg_temp.tl(), 'expiry_date', prev_expiry),
      'prev_license', jsonb_build_object('expiry_date', prev_expiry),
      'row', jsonb_build_object('document_type_id', pg_temp.tl(), 'document_number', 'N-2', 'issue_date', '2026-01-01', 'expiry_date', new_expiry,
                                'remarks', 'edited', 'updated_by', pg_temp.usr())))
$$;
create function pg_temp.mlw(n int, new_expiry date, prev_expiry date) returns jsonb language sql as $$
  select public.doc201_manual_license_write(jsonb_build_object('employee_id', pg_temp.eid(n), 'expiry_date', new_expiry,
    'prev_license', jsonb_build_object('expiry_date', prev_expiry)))
$$;
create function pg_temp.imp(batch uuid, emp int, expiry date, prev date) returns jsonb language sql as $$
  select public.doc201_apply_import_writes(jsonb_build_object('batchId', batch, 'claimedAt', '2026-10-30 10:00:00+00', 'userId', pg_temp.usr(),
    'lescTypeId', pg_temp.tl(), 'recordWrites', '[]'::jsonb, 'events', '[]'::jsonb, 'confirmSubmissionIds', '[]'::jsonb,
    'licenseWrites', jsonb_build_array(jsonb_build_object('employeeId', pg_temp.eid(emp), 'expiry', expiry, 'prevExpiry', prev))))
$$;

-- employees 1..2 belong to the guard accounts; 3..9 are the writer / raw scenarios; 20.. are created per scenario
insert into public.employees (id, employee_type, status, detachment_id, first_name, last_name, user_id)
select pg_temp.eid(n), 'guard', 'on_duty', 'd0c23200-0000-4000-8000-000000000001', 'pgtap', 'lc-' || n,
       case n when 1 then 'd0c23200-0000-4000-b000-000000000003'::uuid when 2 then 'd0c23200-0000-4000-b000-000000000004'::uuid end
  from generate_series(1, 9) n;
insert into public.doc201_import_batches (id, status, commit_plan, commit_started_at)
values ('d0c23200-0000-4000-8000-00000000b001', 'preview', '{}'::jsonb, '2026-10-30 10:00:00+00');

-- ---- S. structure ------------------------------------------------------------------------------------------------------
select is((select relrowsecurity from pg_class where oid = 'public.doc201_license_changes'::regclass), true, 'S1. RLS is on');
select is((select count(*) from pg_policies where schemaname = 'public' and tablename = 'doc201_license_changes'), 1::bigint, 'S2. exactly one policy');
select is((select cmd from pg_policies where schemaname = 'public' and tablename = 'doc201_license_changes'), 'SELECT', 'S3. ... and it is the SELECT policy');
select ok(replace((select qual from pg_policies where schemaname = 'public' and tablename = 'doc201_license_changes'), 'doc201_license_changes', 'T')
        = replace((select qual from pg_policies where schemaname = 'public' and tablename = 'doc201_license_versions'), 'doc201_license_versions', 'T'),
  'S4. the policy predicate is the ledger''s (doc201_license_versions_read), table name aside');
select ok((select qual from pg_policies where schemaname = 'public' and tablename = 'doc201_license_changes') like '%is_admin_tier%'
          and (select qual from pg_policies where schemaname = 'public' and tablename = 'doc201_license_changes') not like '%''admin''%',
  'S5. gated on is_admin_tier, not the literal admin array');
select is((select string_agg(privilege_type, ',' order by privilege_type) from information_schema.role_table_grants
            where table_schema = 'public' and table_name = 'doc201_license_changes' and grantee = 'authenticated'), 'SELECT', 'S6. authenticated holds SELECT only');
select is((select count(*) from information_schema.role_table_grants where table_schema = 'public' and table_name = 'doc201_license_changes' and grantee in ('anon', 'PUBLIC')),
  0::bigint, 'S7. anon / PUBLIC hold nothing');
select ok(has_table_privilege('service_role', 'public.doc201_license_changes', 'SELECT')
          and not has_table_privilege('service_role', 'public.doc201_license_changes', 'INSERT')
          and not has_table_privilege('service_role', 'public.doc201_license_changes', 'UPDATE')
          and not has_table_privilege('service_role', 'public.doc201_license_changes', 'DELETE')
          and not has_table_privilege('service_role', 'public.doc201_license_changes', 'TRUNCATE'),
  'S8. service_role holds SELECT only');
select ok(not has_sequence_privilege('authenticated', 'public.doc201_license_changes_id_seq', 'USAGE')
          and not has_sequence_privilege('anon', 'public.doc201_license_changes_id_seq', 'USAGE'),
  'S9. the identity sequence is granted to no session role');
select is((select confdeltype::text from pg_constraint where conrelid = 'public.doc201_license_changes'::regclass and contype = 'f' and confrelid = 'public.employees'::regclass),
  'c', 'S10. employee_id is a foreign key to employees ON DELETE CASCADE');
select is((select pg_get_constraintdef(oid) from pg_constraint where conrelid = 'public.doc201_license_changes'::regclass and conname = 'doc201_lc_writer_chk'),
  'CHECK ((writer = ANY (ARRAY[''apply_renewal''::text, ''manual_record_write''::text, ''manual_license_write''::text, ''import''::text, ''other''::text, ''ledger_backfill''::text, ''ledger_write''::text])))',
  'S11. the writer CHECK lists the seven values');
select is((select pg_get_triggerdef(oid) from pg_trigger where tgname = 'trg_employees_license_changes' and tgrelid = 'public.employees'::regclass),
  'CREATE TRIGGER trg_employees_license_changes AFTER INSERT OR UPDATE OF license_expiry_date ON public.employees FOR EACH ROW EXECUTE FUNCTION employees_record_license_change()',
  'S12. the recorder: AFTER INSERT OR UPDATE OF license_expiry_date, per row');
select is((select pg_get_triggerdef(oid) from pg_trigger where tgname = 'trg_license_changes_immutable' and tgrelid = 'public.doc201_license_changes'::regclass),
  'CREATE TRIGGER trg_license_changes_immutable BEFORE UPDATE ON public.doc201_license_changes FOR EACH ROW EXECUTE FUNCTION doc201_license_changes_guard()',
  'S13. the row guard: BEFORE UPDATE (no DELETE guard: the cascade must work)');
select is((select pg_get_triggerdef(oid) from pg_trigger where tgname = 'trg_license_changes_no_truncate' and tgrelid = 'public.doc201_license_changes'::regclass),
  'CREATE TRIGGER trg_license_changes_no_truncate BEFORE TRUNCATE ON public.doc201_license_changes FOR EACH STATEMENT EXECUTE FUNCTION doc201_license_changes_guard()',
  'S14. the statement guard: BEFORE TRUNCATE');
select ok(not has_function_privilege('anon', 'public.employees_record_license_change()', 'EXECUTE')
          and not has_function_privilege('authenticated', 'public.employees_record_license_change()', 'EXECUTE')
          and not has_function_privilege('anon', 'public.doc201_license_changes_guard()', 'EXECUTE')
          and not has_function_privilege('authenticated', 'public.doc201_license_changes_guard()', 'EXECUTE')
          and not exists (select 1 from pg_proc p, aclexplode(p.proacl) a
                           where p.oid in ('public.employees_record_license_change()'::regprocedure, 'public.doc201_license_changes_guard()'::regprocedure) and a.grantee = 0),
  'S15. the trigger functions are closed to anon / authenticated / PUBLIC');
select ok((select prosecdef from pg_proc where oid = 'public.employees_record_license_change()'::regprocedure)
          and (select proconfig @> array['search_path=public'] from pg_proc where oid = 'public.employees_record_license_change()'::regprocedure),
  'S16. the recorder is SECURITY DEFINER with a pinned search_path');
select throws_ok($$ insert into public.doc201_license_changes (employee_id, writer) values ('d0c23200-0000-4000-9000-000000000001', 'bogus') $$,
  '23514', null, 'S17. the writer CHECK refuses an unknown writer');
select is((select seqcache from pg_sequence where seqrelid = pg_get_serial_sequence('public.doc201_scan_history', 'id')::regclass), 1::bigint,
  'S18. the doc201_scan_history id sequence has cache 1 (the reader orders a record''s archived scans by it, R-2)');
-- the indexes behind the two whole-log "earliest row" readers (changed_at, id) / (recorded_at, id), and the partial one kept
select is((select indexdef from pg_indexes where schemaname = 'public' and indexname = 'doc201_lc_changed_idx'),
  'CREATE INDEX doc201_lc_changed_idx ON public.doc201_license_changes USING btree (changed_at, id)', 'S18a. plain (changed_at, id) index exists');
select is((select indexdef from pg_indexes where schemaname = 'public' and indexname = 'doc201_lc_recorded_idx'),
  'CREATE INDEX doc201_lc_recorded_idx ON public.doc201_license_changes USING btree (recorded_at, id)', 'S18b. plain (recorded_at, id) index exists');
select is((select indexdef from pg_indexes where schemaname = 'public' and indexname = 'doc201_lc_other_changed_idx'),
  'CREATE INDEX doc201_lc_other_changed_idx ON public.doc201_license_changes USING btree (changed_at) WHERE (writer = ''other''::text)', 'S18c. the partial writer=other index is kept');
-- the label is statement-scoped: no writer carries it as a function SET (a function-level SET was refused on a non-superuser, R-10)
select is((select count(*) from pg_proc p where p.pronamespace = 'public'::regnamespace
            and p.proname in ('doc201_manual_record_write', 'doc201_apply_renewal', 'doc201_apply_import_writes', 'doc201_manual_license_write')
            and exists (select 1 from unnest(coalesce(p.proconfig, '{}')) c where c like 'doc201.license_writer%')), 0::bigint,
  'S19. no writer carries the label in proconfig');
select ok((select proconfig @> array['search_path=public', 'lock_timeout=10s', 'statement_timeout=30s'] and cardinality(proconfig) = 3
             from pg_proc where oid = 'public.doc201_manual_record_write(jsonb)'::regprocedure)
          and (select proconfig @> array['search_path=public', 'lock_timeout=10s', 'statement_timeout=30s'] and cardinality(proconfig) = 3
             from pg_proc where oid = 'public.doc201_apply_renewal(jsonb)'::regprocedure)
          and (select proconfig @> array['search_path=public', 'lock_timeout=10s', 'statement_timeout=30s'] and cardinality(proconfig) = 3
             from pg_proc where oid = 'public.doc201_manual_license_write(jsonb)'::regprocedure)
          and (select proconfig @> array['search_path=public', 'statement_timeout=120s'] and cardinality(proconfig) = 2
             from pg_proc where oid = 'public.doc201_apply_import_writes(jsonb)'::regprocedure),
  'S20. the four writers keep exactly their previous SET clauses');
select ok((select bool_and(prosecdef) from pg_proc where oid in ('public.doc201_manual_record_write(jsonb)'::regprocedure, 'public.doc201_apply_renewal(jsonb)'::regprocedure,
                                                                  'public.doc201_manual_license_write(jsonb)'::regprocedure, 'public.doc201_apply_import_writes(jsonb)'::regprocedure))
          and (select count(*) from pg_proc p, aclexplode(p.proacl) a
                where p.oid in ('public.doc201_manual_record_write(jsonb)'::regprocedure, 'public.doc201_apply_renewal(jsonb)'::regprocedure,
                                'public.doc201_manual_license_write(jsonb)'::regprocedure, 'public.doc201_apply_import_writes(jsonb)'::regprocedure)
                  and a.privilege_type = 'EXECUTE' and a.grantee <> (select oid from pg_roles where rolname = 'postgres')) = 4
          and not has_function_privilege('anon', 'public.doc201_manual_record_write(jsonb)', 'EXECUTE')
          and not has_function_privilege('authenticated', 'public.doc201_apply_renewal(jsonb)', 'EXECUTE')
          and not has_function_privilege('authenticated', 'public.doc201_manual_license_write(jsonb)', 'EXECUTE')
          and not has_function_privilege('authenticated', 'public.doc201_apply_import_writes(jsonb)', 'EXECUTE')
          and has_function_privilege('service_role', 'public.doc201_manual_record_write(jsonb)', 'EXECUTE')
          and has_function_privilege('service_role', 'public.doc201_apply_renewal(jsonb)', 'EXECUTE')
          and has_function_privilege('service_role', 'public.doc201_manual_license_write(jsonb)', 'EXECUTE')
          and has_function_privilege('service_role', 'public.doc201_apply_import_writes(jsonb)', 'EXECUTE'),
  'S21. the four writers stay SECURITY DEFINER, service_role-only (one non-owner EXECUTE grant each)');
select ok(exists (select 1 from public.notification_registry
                   where source = 'admin' and key = 'doc201.license_offscreen_digest' and enabled and not mandatory and route_via_registry
                     and channels = array['in_app', 'email'] and severity = 'medium' and topic = 'Deployment'
                     and audience @> '[{"t":"owner"}]'::jsonb and audience @> '[{"t":"class_admin","c":"hr"}]'::jsonb and audience @> '[{"t":"class_admin","c":"deployment"}]'::jsonb),
  'S22. the registry row doc201.license_offscreen_digest: admin source, enabled, optional, routed, in-app + email, owner + HR + Deployment admins');
select is((select row(severity, topic, channels, mandatory, route_via_registry, action_required)::text from public.notification_registry where key = 'doc201.license_offscreen_digest'),
  (select row(severity, topic, channels, mandatory, route_via_registry, action_required)::text from public.notification_registry where key = 'doc201.overdue_promises_digest'),
  'S23. ... and it is shaped like the overdue-promises digest row it is modelled on');

-- ---- W. recorder + writer label ----------------------------------------------------------------------------------------
select is(pg_temp.label(), '', 'W0. no label is set at the start of the test transaction');
-- a raw UPDATE of a licence-less employee: 'other', old NULL
update public.employees set license_expiry_date = '2026-06-01' where id = pg_temp.eid(3);
select is(pg_temp.lc(3), 'other:->2026-06-01', 'W1. a raw UPDATE setting a first date logs other (old NULL)');
select ok((select (old_generation is null and new_generation = pg_temp.lgen(3) and changed_at = recorded_at) from public.doc201_license_changes where employee_id = pg_temp.eid(3)),
  'W2. ... old_generation NULL, new_generation = the token minted for it, changed_at = recorded_at');
-- (a) doc201_apply_renewal
insert into public.employee_document_records (employee_id, document_type_id, expiry_date, issue_date)
values (pg_temp.eid(3), pg_temp.tl(), '2026-06-01', '2026-01-01');
create temp table w3 as select pg_temp.lgen(3) as t_before;
select public.doc201_apply_renewal(pg_temp.ren(3, pg_temp.tl(), '2031-01-01', '2026-06-01'));
select is(pg_temp.lc(3), 'other:->2026-06-01 | apply_renewal:2026-06-01>2031-01-01', 'W3. doc201_apply_renewal logs apply_renewal');
select ok((select old_generation = (select t_before from w3) and new_generation = pg_temp.lgen(3) and old_generation <> new_generation
             from public.doc201_license_changes where employee_id = pg_temp.eid(3) and writer = 'apply_renewal'),
  'W4. ... with the old and the new token');
select is(pg_temp.label(), '', 'W5. ... and nothing is left in the label setting afterwards');
update public.employees set license_expiry_date = '2032-02-02' where id = pg_temp.eid(3);
select is(pg_temp.lastw(3), 'other', 'W6. a raw UPDATE right after it, in the SAME transaction, is other (no leak)');
-- (b) doc201_manual_record_write: a hand save that syncs the licence
update public.employees set license_expiry_date = '2026-06-01' where id = pg_temp.eid(4);
select is(pg_temp.lc(4), 'other:->2026-06-01', 'W7. a raw first date on another employee logs other (old NULL)');
insert into public.employee_document_records (employee_id, document_type_id, expiry_date, issue_date)
values (pg_temp.eid(4), pg_temp.tl(), '2026-06-01', '2026-01-01');
select pg_temp.mrw_sync(4, '2026-06-01', '2028-01-01');
select is(pg_temp.lc(4), 'other:->2026-06-01 | manual_record_write:2026-06-01>2028-01-01', 'W8. doc201_manual_record_write (licence sync) logs manual_record_write');
select is(pg_temp.label(), '', 'W9. ... nothing is left in the label setting');
update public.employees set license_expiry_date = '2029-03-03' where id = pg_temp.eid(4);
select is(pg_temp.lastw(4), 'other', 'W10. a raw UPDATE right after it is other');
-- (c) doc201_manual_license_write, and a no-op call before a raw UPDATE
update public.employees set license_expiry_date = '2026-07-07' where id = pg_temp.eid(5);
select pg_temp.mlw(5, '2027-07-07', '2026-07-07');
select is(pg_temp.lc(5), 'other:->2026-07-07 | manual_license_write:2026-07-07>2027-07-07', 'W11. doc201_manual_license_write logs manual_license_write');
update public.employees set license_expiry_date = '2028-08-08' where id = pg_temp.eid(5);
select is(pg_temp.lastw(5), 'other', 'W12. a raw UPDATE right after it is other');
select is((pg_temp.mlw(5, '2028-08-08', '2028-08-08') ->> 'synced')::boolean, false, 'W13. a call whose target is already current is a no-op ...');
update public.employees set license_expiry_date = '2029-09-09' where id = pg_temp.eid(5);
select ok(pg_temp.lastw(5) = 'other' and pg_temp.lcn(5) = 4, 'W14. ... it logs nothing, and a raw UPDATE after it is other');
-- clearing the licence through the writer: a row with new_expiry NULL
select pg_temp.mlw(5, null, '2029-09-09');
select ok(pg_temp.lastw(5) = 'manual_license_write' and (select new_expiry is null and new_generation is null and old_expiry = '2029-09-09'
             from public.doc201_license_changes where employee_id = pg_temp.eid(5) order by id desc limit 1),
  'W15. clearing the date through the writer logs a row with new_expiry NULL (and no token)');
-- (d) doc201_apply_import_writes: one label around the whole set-based statement
update public.employees set license_expiry_date = '2026-09-09' where id = pg_temp.eid(6);
select pg_temp.imp('d0c23200-0000-4000-8000-00000000b001', 6, '2027-09-09', '2026-09-09');
select is(pg_temp.lc(6), 'other:->2026-09-09 | import:2026-09-09>2027-09-09', 'W16. doc201_apply_import_writes logs import');
select is(pg_temp.label(), '', 'W17. ... nothing is left in the label setting');
update public.employees set license_expiry_date = '2028-09-09' where id = pg_temp.eid(6);
select is(pg_temp.lastw(6), 'other', 'W18. a raw UPDATE right after it is other');
-- an import call that writes no licence (empty licenseWrites) still sets and restores the label around its statement
select public.doc201_apply_import_writes(jsonb_build_object('batchId', 'd0c23200-0000-4000-8000-00000000b001', 'claimedAt', '2026-10-30 10:00:00+00',
  'userId', pg_temp.usr(), 'lescTypeId', pg_temp.tl(), 'recordWrites', '[]'::jsonb, 'licenseWrites', '[]'::jsonb, 'events', '[]'::jsonb, 'confirmSubmissionIds', '[]'::jsonb));
update public.employees set license_expiry_date = '2029-10-10' where id = pg_temp.eid(6);
select ok(pg_temp.lastw(6) = 'other' and pg_temp.lcn(6) = 4, 'W19. an import call with no licence writes logs nothing, and a raw UPDATE after it is other');
-- (e) a labelled RPC raising inside a caller's EXCEPTION block: the label dies with the aborted subtransaction
create function public.pgtap_lc_boom() returns trigger language plpgsql as $$
begin
  if NEW.license_expiry_date = '2099-01-01' then raise exception 'pgtap boom'; end if;
  return NEW;
end $$;
create trigger pgtap_lc_boom before update on public.employees for each row execute function public.pgtap_lc_boom();
do $$
begin
  perform pg_temp.mlw(5, '2099-01-01', null);   -- sets the label, then its licence UPDATE raises inside the BEFORE trigger
  raise exception 'pgtap: the boom trigger did not fire';
exception when others then
  if sqlerrm <> 'pgtap boom' then raise; end if;
end $$;
drop trigger pgtap_lc_boom on public.employees;
select is(pg_temp.label(), '', 'W20. a writer that raised inside a caller''s EXCEPTION block leaves no label behind');
update public.employees set license_expiry_date = '2030-11-11' where id = pg_temp.eid(5);
select ok(pg_temp.lastw(5) = 'other' and pg_temp.lcn(5) = 6, 'W21. ... nothing was logged for the aborted write, and a raw UPDATE after it is other');
-- (f) a re-used token with a new date logs (the ledger cannot express it); a token-only change, a same date and an unrelated edit do not
update public.employees set license_expiry_date = '2026-01-01' where id = pg_temp.eid(7);
create temp table w7 as select pg_temp.lgen(7) as t1;
update public.employees set license_expiry_date = '2027-01-01' where id = pg_temp.eid(7);
update public.employees set license_generation = (select t1 from w7), license_expiry_date = '2028-01-01' where id = pg_temp.eid(7);
select ok(pg_temp.lc(7) = 'other:->2026-01-01 | other:2026-01-01>2027-01-01 | other:2027-01-01>2028-01-01'
          and (select new_generation = (select t1 from w7) and old_generation <> new_generation
                 from public.doc201_license_changes where employee_id = pg_temp.eid(7) order by id desc limit 1),
  'W22. an old token put back with a new date logs a row (new_generation = the re-used token)');
update public.employees set license_generation = gen_random_uuid() where id = pg_temp.eid(7);
update public.employees set license_expiry_date = '2028-01-01' where id = pg_temp.eid(7);
update public.employees set license_expiry_date = license_expiry_date, license_generation = license_generation where id = pg_temp.eid(7);
update public.employees set first_name = 'pgtap-renamed' where id = pg_temp.eid(7);
select is(pg_temp.lcn(7), 3::bigint, 'W23. a token-only change, a raw UPDATE to the same date and an unrelated edit log nothing');
update public.employees set license_expiry_date = null where id = pg_temp.eid(7);
select is(pg_temp.lastw(7) || ':' || (select old_expiry || '>' || coalesce(new_expiry::text, '-') from public.doc201_license_changes where employee_id = pg_temp.eid(7) order by id desc limit 1),
  'other:2028-01-01>-', 'W24. a raw clearing of the date logs new_expiry NULL');
update public.employees set license_expiry_date = '2029-01-01' where id = pg_temp.eid(7);
select ok(pg_temp.lcn(7) = 5 and (select old_expiry is null and new_expiry = '2029-01-01' from public.doc201_license_changes where employee_id = pg_temp.eid(7) order by id desc limit 1),
  'W25. ... and re-dating after it logs old NULL');
-- (g) INSERT with / without a date, INSERT ... ON CONFLICT DO UPDATE
insert into public.employees (id, employee_type, status, detachment_id, first_name, last_name, license_expiry_date)
values (pg_temp.eid(20), 'guard', 'on_duty', 'd0c23200-0000-4000-8000-000000000001', 'pgtap', 'lc-20', '2029-03-03');
insert into public.employees (id, employee_type, status, detachment_id, first_name, last_name)
values (pg_temp.eid(21), 'guard', 'on_duty', 'd0c23200-0000-4000-8000-000000000001', 'pgtap', 'lc-21');
select ok(pg_temp.lc(20) = 'other:->2029-03-03' and pg_temp.lcn(21) = 0, 'W26. an INSERT with a licence date logs one other row, an INSERT without one logs nothing');
insert into public.employees (id, employee_type, status, detachment_id, first_name, last_name, license_expiry_date)
values (pg_temp.eid(20), 'guard', 'on_duty', 'd0c23200-0000-4000-8000-000000000001', 'pgtap', 'lc-20', '2031-03-03')
on conflict (id) do update set license_expiry_date = excluded.license_expiry_date;
select is(pg_temp.lc(20), 'other:->2029-03-03 | other:2029-03-03>2031-03-03', 'W27. INSERT ... ON CONFLICT DO UPDATE changing the date logs exactly one row');
insert into public.employees (id, employee_type, status, detachment_id, first_name, last_name, license_expiry_date)
values (pg_temp.eid(20), 'guard', 'on_duty', 'd0c23200-0000-4000-8000-000000000001', 'pgtap', 'lc-20', '2031-03-03')
on conflict (id) do update set license_expiry_date = excluded.license_expiry_date;
select is(pg_temp.lcn(20), 2::bigint, 'W28. ... and the same upsert with an unchanged date logs nothing');
-- (h) changed_at = recorded_at on EVERY trigger row (#2134): the column comment promises it, but both columns default to their own
-- clock_timestamp() read, so a row can straddle a microsecond. One statement writing 300 rows makes that straddle near certain on the old
-- recorder (W2 above checks a single row and flaked in CI); the recorder must read the clock ONCE for the pair.
insert into public.employees (id, employee_type, status, detachment_id, first_name, last_name)
select pg_temp.eid(n), 'guard', 'on_duty', 'd0c23200-0000-4000-8000-000000000001', 'pgtap', 'lc-' || n
  from generate_series(1000, 1299) n;
update public.employees set license_expiry_date = '2033-03-03'
 where id in (select pg_temp.eid(n) from generate_series(1000, 1299) n);
select is((select count(*) from public.doc201_license_changes where employee_id in (select pg_temp.eid(n) from generate_series(1000, 1299) n)),
  300::bigint, 'W29. one UPDATE of 300 licence dates logs 300 rows');
select is((select count(*) from public.doc201_license_changes
            where employee_id in (select pg_temp.eid(n) from generate_series(1000, 1299) n) and changed_at <> recorded_at),
  0::bigint, 'W30. ... and every one of them has changed_at = recorded_at (one clock read per row)');

-- ---- G. insert-only guard, cascade -------------------------------------------------------------------------------------
select throws_ok($$ update public.doc201_license_changes set writer = 'import' where employee_id = 'd0c23200-0000-4000-9000-000000000003' $$,
  'P0001', 'doc201_license_changes is insert-only', 'G1. an UPDATE is refused, even for the owner');
select throws_ok($$ update public.doc201_license_changes set changed_at = now() $$, 'P0001', null, 'G2. ... any column');
select throws_ok($$ truncate public.doc201_license_changes $$, 'P0001', 'doc201_license_changes is insert-only', 'G3. TRUNCATE is refused, even for the owner');
insert into public.employees (id, employee_type, status, detachment_id, first_name, last_name, license_expiry_date)
values (pg_temp.eid(22), 'guard', 'on_duty', 'd0c23200-0000-4000-8000-000000000001', 'pgtap', 'lc-22', '2029-05-05');
select is(pg_temp.lcn(22), 1::bigint, 'G4. a doomed employee has one log row ...');
select lives_ok($$ delete from public.employees where id = 'd0c23200-0000-4000-9000-000000000016' $$, 'G5. ... the employee can be deleted ...');
select is(pg_temp.lcn(22), 0::bigint, 'G6. ... and the FK cascade removed the row (a row DELETE guard would have blocked it)');

-- ---- R. RLS under real roles -------------------------------------------------------------------------------------------
-- employee 1 (guard 1) and employee 2 (guard 2) get rows; 3..9 above already hold rows
update public.employees set license_expiry_date = '2027-02-02' where id = pg_temp.eid(1);
update public.employees set license_expiry_date = '2027-03-03' where id = pg_temp.eid(2);
select set_config('pgtap.lc_r0', (select count(*) from public.doc201_license_changes)::text, true);
-- the supervisor account supervises D1, where every fixture guard works (#2697: a supervisor reads only the guards of their detachments)
insert into public.employees (id, employee_type, status, detachment_id, first_name, last_name, user_id)
values (pg_temp.eid(901), 'supervisor', 'on_duty', null, 'pgtap', 'lc-sup', 'd0c23200-0000-4000-b000-000000000002');
insert into public.detachment_supervisors (detachment_id, employee_id, position)
values ('d0c23200-0000-4000-8000-000000000001', pg_temp.eid(901), 'Supervisor');
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"d0c23200-0000-4000-b000-000000000003","role":"authenticated"}', true);
select is((select count(*) from public.doc201_license_changes), 1::bigint, 'R1a. guard 1 reads exactly their own row');
select is((select count(*) from public.doc201_license_changes where employee_id = 'd0c23200-0000-4000-9000-000000000001'), 1::bigint, 'R1b. ... which is theirs');
select throws_ok($$ insert into public.doc201_license_changes (employee_id, writer) values ('d0c23200-0000-4000-9000-000000000001', 'other') $$, '42501', null, 'R2a. a session cannot INSERT');
select throws_ok($$ update public.doc201_license_changes set writer = 'other' $$, '42501', null, 'R2b. a session cannot UPDATE');
select throws_ok($$ delete from public.doc201_license_changes $$, '42501', null, 'R2c. a session cannot DELETE');
select throws_ok($$ truncate public.doc201_license_changes $$, '42501', null, 'R2d. a session cannot TRUNCATE');
select set_config('request.jwt.claims', '{"sub":"d0c23200-0000-4000-b000-000000000004","role":"authenticated"}', true);
select is((select count(*) from public.doc201_license_changes where employee_id = 'd0c23200-0000-4000-9000-000000000001'), 0::bigint, 'R3a. guard 2 cannot read guard 1''s row');
select is((select count(*) from public.doc201_license_changes), 1::bigint, 'R3b. ... and reads only their own');
select set_config('request.jwt.claims', '{"sub":"d0c23200-0000-4000-b000-000000000005","role":"authenticated"}', true);
select is((select count(*) from public.doc201_license_changes), 0::bigint, 'R4. a plain sa reads nothing');
select set_config('request.jwt.claims', '{"sub":"d0c23200-0000-4000-b000-000000000002","role":"authenticated"}', true);
select cmp_ok((select count(*) from public.doc201_license_changes), '=', current_setting('pgtap.lc_r0')::bigint, 'R5. an active supervisor of D1 reads every row (all fixture guards work in D1)');
select set_config('request.jwt.claims', '{"sub":"d0c23200-0000-4000-b000-000000000001","role":"authenticated"}', true);
select cmp_ok((select count(*) from public.doc201_license_changes), '=', current_setting('pgtap.lc_r0')::bigint, 'R6. an admin-tier user reads every row');
-- a session editing the licence directly is logged as 'other' (the recorder is SECURITY DEFINER; the session holds no log write grant)
select lives_ok($$ update public.employees set license_expiry_date = '2027-08-08' where id = 'd0c23200-0000-4000-9000-000000000002' $$,
  'R7a. an admin-tier session''s direct licence edit succeeds');
reset role;
select is(pg_temp.lc(2), 'other:->2027-03-03 | other:2027-03-03>2027-08-08', 'R7b. ... and it is logged as other (a direct edit is exactly an off-screen change)');
set local role service_role;
select cmp_ok((select count(*) from public.doc201_license_changes), '>=', 1::bigint, 'R8a. the service role reads the log');
select throws_ok($$ insert into public.doc201_license_changes (employee_id, writer) values ('d0c23200-0000-4000-9000-000000000001', 'other') $$, '42501', null, 'R8b. ... and cannot write it');
reset role;
set local role anon;
select throws_ok($$ select count(*) from public.doc201_license_changes $$, '42501', null, 'R9. anon cannot read the log');
reset role;

-- ---- C. the ledger copy (the migration's INSERT ... SELECT, re-run; __tests__ asserts it is the same statement) ----------------
-- fixtures: one conflicted ledger row (a token re-written with another date) and one 'backfill' row
update public.employees set license_expiry_date = '2026-01-01' where id = pg_temp.eid(8);
create temp table c8 as select pg_temp.lgen(8) as t1;
update public.employees set license_expiry_date = '2027-01-01' where id = pg_temp.eid(8);
update public.employees set license_generation = (select t1 from c8), license_expiry_date = '2028-01-01' where id = pg_temp.eid(8);
insert into public.doc201_license_versions (employee_id, license_generation, license_expiry_date, source, recorded_at)
values (pg_temp.eid(9), 'd0c23200-0000-4000-a000-0000000000b9', '2026-12-12', 'backfill', '2026-11-01 00:00:00+00');
create function pg_temp.copy_ledger() returns void language sql as $$
  INSERT INTO public.doc201_license_changes
    (employee_id, old_expiry, new_expiry, old_generation, new_generation, writer, ledger_conflicted, changed_at, recorded_at)
  SELECT v.employee_id, NULL, v.license_expiry_date, NULL, v.license_generation,
         CASE v.source WHEN 'backfill' THEN 'ledger_backfill' ELSE 'ledger_write' END,
         v.conflicted, v.recorded_at, now()
    FROM public.doc201_license_versions v
   ORDER BY v.recorded_at, v.id
$$;
create temp table cp0 as select
  (select count(*) from public.doc201_license_versions) as ledger_n,
  (select count(*) from public.doc201_license_changes where writer in ('ledger_backfill', 'ledger_write')) as copied_before,
  (select max(id) from public.doc201_license_changes) as max_id;
select pg_temp.copy_ledger();
select is((select count(*) from public.doc201_license_changes where writer in ('ledger_backfill', 'ledger_write')) - (select copied_before from cp0), (select ledger_n from cp0),
  'C1. copied rows = ledger rows at copy time');
select ok(not exists (select 1 from public.doc201_license_changes where id > (select max_id from cp0) and (old_expiry is not null or old_generation is not null)),
  'C2. old_* are NULL on every copied row (never invented)');
select ok((select ledger_conflicted from public.doc201_license_changes c where c.id > (select max_id from cp0) and c.employee_id = pg_temp.eid(8) and c.new_generation = (select t1 from c8))
          and (select count(*) from public.doc201_license_changes where id > (select max_id from cp0) and ledger_conflicted) = (select count(*) from public.doc201_license_versions where conflicted),
  'C3. the conflicted flag is carried');
select is((select writer from public.doc201_license_changes where id > (select max_id from cp0) and employee_id = pg_temp.eid(9)), 'ledger_backfill', 'C4. source backfill -> ledger_backfill');
select is((select writer from public.doc201_license_changes where id > (select max_id from cp0) and employee_id = pg_temp.eid(8) and new_generation = (select t1 from c8)), 'ledger_write', 'C5. source write -> ledger_write');
select ok(not exists (select 1 from public.doc201_license_changes c join public.doc201_license_versions v
                        on v.employee_id = c.employee_id and v.license_generation = c.new_generation
                       where c.id > (select max_id from cp0) and (c.changed_at <> v.recorded_at or c.new_expiry is distinct from v.license_expiry_date)),
  'C6. changed_at = the ledger''s recorded_at and new_expiry = its date');
select is((select count(distinct recorded_at) from public.doc201_license_changes where id > (select max_id from cp0)), 1::bigint, 'C7. every copied row carries the one migration time as recorded_at');
select ok((select bool_and(a.recorded_at <= b.recorded_at) from (select v.recorded_at, row_number() over (order by c.id) rn
             from public.doc201_license_changes c join public.doc201_license_versions v on v.employee_id = c.employee_id and v.license_generation = c.new_generation
            where c.id > (select max_id from cp0)) a join (select v.recorded_at, row_number() over (order by c.id) rn
             from public.doc201_license_changes c join public.doc201_license_versions v on v.employee_id = c.employee_id and v.license_generation = c.new_generation
            where c.id > (select max_id from cp0)) b on b.rn = a.rn + 1),
  'C8. the identity ids follow the ledger''s recorded_at order');

select * from finish();
rollback;
