-- Proof for 20270117100100_doc201_renewal_address_approval.sql (F5, PR 1): the approver's address check on a renewal: tables, the non-API schema doc201_private,
-- twelve SECURITY INVOKER functions, the publish trigger and the second source of the waiting rule. Run by `supabase test db`; everything rolls back,
-- synthetic fixtures only (.invalid addresses, fixed UUIDs, invented street names). Two-session races: scripts/sql-arms/20270117100000-doc201-renewal-address-approval.mjs.
--
-- ROLE RULE. Fixtures are written by the test owner; every functional call of the checked transitions (claim, recovery, close, revert, decide, the recovery
-- read) and every read of the owned rows runs under `set local role service_role`, the role the app calls them as. The owner can read auth.users and
-- would hide a privilege failure (an audit email joined from auth.users raises 42501 for service_role). No GRANT on auth.users anywhere in this file.
--
-- Failures this file catches (each assertion names its own):
--   S  structure / privileges: a session role reaching the tables, the private schema or any function; a SECURITY DEFINER function (owner rights); a function
--      without timeouts (hangs an approval behind an import); a session role firing the publish trigger.
--   V  validation: a CHECK violation echoing a typed home address in an error; a string "true" read as the bulk flag; a missing key accepted.
--   C  claim: a refused check leaving the claim behind; a loser of the claim recording a check; a dead earlier attempt blocking every later approval.
--   P  publication: a provisional row visible before apply commits; a second audit row on retry; the trigger breaking or auditing every renewal approval.
--   R  replay: a lost-response redelivery turned into a second row, a second audit row or a refusal.
--   T  revert and tombstone: a delayed or redelivered claim landing after its revert; a typed address left behind on a never-approved submission.
--   Q  recovery and checked close: a recovery without a check; a close whose refused check leaves the submission closed.
--   D  decide a correction: a second writer overwriting what a guard just changed; a free-text city reaching the option list; a lost response attributed to
--      the wrong call; the home pin kept after a real change.
--   W  waiting / labels / recovery read: a provisional, decided, rejected or abandoned row listed; an address column in a list payload.
begin;
create extension if not exists pgtap with schema extensions;
select plan(220);

-- ---- fixtures: a real (non-pg_temp) schema so the helpers stay callable under set local role ------------------------------
create schema f5t;
grant usage on schema f5t to anon, authenticated, service_role;
create function f5t.uid(n int) returns uuid language sql immutable as $$ select ('f5a0a000-0000-4000-b000-' || lpad(to_hex(n), 12, '0'))::uuid $$;
create function f5t.eid(n int) returns uuid language sql immutable as $$ select ('f5a0a000-0000-4000-9000-' || lpad(to_hex(n), 12, '0'))::uuid $$;
create function f5t.sid(n int) returns uuid language sql immutable as $$ select ('f5a0a000-0000-4000-a000-' || lpad(to_hex(n), 12, '0'))::uuid $$;
create function f5t.cid(n int) returns uuid language sql immutable as $$ select ('f5a0a000-0000-4000-c000-' || lpad(to_hex(n), 12, '0'))::uuid $$;
-- ta() is a REAL address document type (nbi_clearance: the migration's seed); tb() is a type the check must refuse (not an address document)
create function f5t.ta() returns uuid language sql stable as $$ select id from public.document_types where key = 'nbi_clearance' $$;
create function f5t.tb() returns uuid language sql immutable as $$ select 'f5a0a000-0000-4000-8000-00000000a002'::uuid $$;

-- users: 1 admin, 2 super_admin, 3 supervisor; profiles.email is mixed case on purpose (the audit row lowercases it)
insert into auth.users (id, email, aud, role)
select f5t.uid(n), 'pgtap-f5-' || n || '@pgtap.invalid', 'authenticated', 'authenticated' from generate_series(1, 4) n;
update public.profiles set roles = array['admin'], status = 'active', full_name = 'F5 Admin', email = 'F5-Admin@PGTAP.invalid' where id = f5t.uid(1);
update public.profiles set roles = array['super_admin', 'admin'], status = 'active', full_name = 'F5 Super', email = 'F5-Super@PGTAP.invalid' where id = f5t.uid(2);
update public.profiles set roles = array['supervisor'], status = 'active', full_name = 'F5 Sup', email = 'F5-Sup@PGTAP.invalid' where id = f5t.uid(3);
update public.profiles set roles = array['guard'], status = 'active', full_name = 'F5 Guard', last_accessibility_at = '2026-01-01 00:00:00+00' where id = f5t.uid(4);

-- open types, like every type renewed today (a new type is HR-only unless said otherwise)
insert into public.document_types (id, key, label, requires_expiry, hr_only) values (f5t.tb(), 'pgtap_f5_b', 'pgTAP F5 B (not an address document)', true, false);
-- employees 1..60, each with its own address on file; 59 has none; 60 has a 250-character historical street; employee 1 is user 4 (guard)
insert into public.employees (id, employee_type, status, first_name, last_name, user_id, street, barangay, city, province)
select f5t.eid(n), 'guard', 'on_duty', 'pgtap', 'f5-' || n, case n when 1 then f5t.uid(4) end,
       case n when 59 then null when 60 then repeat('H', 250) else 'pgtap ' || n || ' Old St' end,
       case n when 59 then null else 'Old Brgy ' || n end, case n when 59 then null else 'Pgtap Old City' end, case n when 59 then null else 'Old Prov' end
  from generate_series(1, 60) n;
-- the managed city list: a listed city and an alias of it
insert into public.option_list_values (list_key, label) values ('city', 'Pgtap New City');
insert into public.option_list_aliases (list_key, alias_norm, option_id)
select 'city', 'pgtap renamed city', id from public.option_list_values where list_key = 'city' and label = 'Pgtap New City';

create function f5t.sub(n int, st text default 'pending') returns void language sql as $$
  insert into public.doc201_renewal_submissions (id, employee_id, document_type_id, status, proposed_expiry, file_path, submitted_by)
  values (f5t.sid(n), f5t.eid(n), f5t.ta(), st, '2031-01-01', 'renewals/pgtap-f5-' || n, f5t.uid(1)) $$;
-- a submission of a chosen document type (by key)
create function f5t.subt(n int, k text) returns void language sql as $$
  insert into public.doc201_renewal_submissions (id, employee_id, document_type_id, status, proposed_expiry, file_path, submitted_by)
  select f5t.sid(n), f5t.eid(n), d.id, 'pending', '2031-01-01', 'renewals/pgtap-f5-' || n, f5t.uid(1) from public.document_types d where d.key = k $$;
create function f5t.ev(n int) returns void language sql as $$
  insert into public.employee_document_events (submission_id, employee_id, document_type_id, kind, new_expiry)
  values (f5t.sid(n), f5t.eid(n), f5t.ta(), 'renewed', '2031-01-01') $$;
create function f5t.rec(n int) returns void language sql as $$
  insert into public.employee_document_records (employee_id, document_type_id, expiry_date, pending_renewal_id)
  values (f5t.eid(n), f5t.ta(), '2031-01-01', f5t.sid(n)) $$;
-- the check payloads as the app will send them: expected_* read from the employee row exactly as the detail loader would
create function f5t.exp(e int) returns jsonb language sql as $$
  select jsonb_build_object('expected_street', street, 'expected_barangay', barangay, 'expected_city', city, 'expected_province', province)
    from public.employees where id = f5t.eid(e) $$;
create function f5t.m(e int, bulk boolean default false) returns jsonb language sql as $$
  select jsonb_build_object('check', 'matches', 'via_bulk', bulk) || f5t.exp(e) $$;
create function f5t.c(e int, st text default 'pgtap 7 New Ave', br text default 'New Brgy', ci text default 'Pgtap New City', pr text default 'New Prov') returns jsonb language sql as $$
  select jsonb_build_object('check', 'corrected', 'via_bulk', false, 'street', st, 'barangay', br, 'city', ci, 'province', pr) || f5t.exp(e) $$;
create function f5t.claim(n int, c int, chk jsonb, actor int default 1) returns jsonb language sql as $$
  select public.doc201_renewal_claim_approve_checked(f5t.sid(n), f5t.uid(actor), f5t.cid(c), '2031-01-01'::date, chk) $$;
create function f5t.recover(n int, a int, chk jsonb, actor int default 1) returns jsonb language sql as $$
  select public.doc201_renewal_recover_approved_checked(f5t.sid(n), f5t.uid(actor), f5t.cid(a), '2031-01-01'::date, chk) $$;
create function f5t.close(n int, a int, chk jsonb, actor int default 1) returns jsonb language sql as $$
  select public.doc201_close_already_current_checked(f5t.sid(n), f5t.uid(actor), f5t.cid(a), '2031-01-02'::date, '2031-01-01'::date, chk) $$;
create function f5t.revert(n int, c int) returns text language sql as $$
  select public.doc201_renewal_revert_claim_checked(f5t.sid(n), f5t.cid(c)) ->> 'status' $$;
-- the apply the app runs after the claim (payload as the app sends it)
create function f5t.apl(n int, c int, actor int default 1, exp date default '2031-01-01') returns void language sql as $$
  select public.doc201_apply_renewal(jsonb_build_object('employee_id', f5t.eid(n), 'document_type_id', f5t.ta(), 'submission_id', f5t.sid(n),
    'expiry_date', '2031-01-01'::date, 'document_number', 'N-A', 'file_path', 'p/f5-' || n, 'file_name', 'x', 'file_size', 1, 'mime_type', 'image/png',
    'reminded_thresholds', '[]'::jsonb, 'updated_by', f5t.uid(actor), 'is_lesc', false, 'event_kind', 'renewed', 'old_expiry', null,
    'new_expiry', '2031-01-01'::date, 'claim_expiry', exp, 'claim_id', f5t.cid(c))) $$;
create function f5t.st(n int) returns text language sql as $$
  select status || '/' || coalesce(claim_id::text, '-') || '/' || coalesce(decided_by::text, '-') from public.doc201_renewal_submissions where id = f5t.sid(n) $$;
create function f5t.rows(n int) returns bigint language sql as $$ select count(*) from public.doc201_renewal_address_approval where submission_id = f5t.sid(n) $$;
create function f5t.audits(n int) returns bigint language sql as $$
  select count(*) from public.audit_log where action = 'doc201_renewal.address_check' and resource_id = f5t.sid(n)::text $$;
create function f5t.pub(n int) returns boolean language sql as $$
  select published_at is not null from public.doc201_renewal_address_approval where submission_id = f5t.sid(n) $$;
create function f5t.owned(n int) returns boolean language sql as $$ select public.doc201_renewal_address_approval_owned(f5t.sid(n)) $$;
create function f5t.tomb(n int) returns bigint language sql as $$ select count(*) from public.doc201_renewal_attempt_cancel where submission_id = f5t.sid(n) $$;
create function f5t.waits(n int) returns boolean language sql as $$ select exists (select 1 from public.doc201_renewal_address_waiting() w where w.submission_id = f5t.sid(n)) $$;
create function f5t.addr(n int) returns text language sql as $$ select concat_ws('|', street, barangay, city, province) from public.employees where id = f5t.eid(n) $$;
-- a published, owned, undecided correction (claim + apply), ready to decide
create function f5t.published_correction(n int, st text default 'pgtap 7 New Ave', ci text default 'Pgtap New City') returns void language plpgsql as $$
begin
  perform f5t.sub(n);
  perform f5t.claim(n, n, f5t.c(n, st, 'New Brgy', ci, 'New Prov'));
  perform f5t.apl(n, n);
end $$;
-- the error an input path raises, as one string: SQLSTATE | message | detail | hint
create function f5t.err(q text) returns text language plpgsql as $$
declare s text; m text; d text; h text;
begin
  execute q;
  return 'no error';
exception when others then
  get stacked diagnostics s = returned_sqlstate, m = message_text, d = pg_exception_detail, h = pg_exception_hint;
  return s || '|' || m || '|' || coalesce(d, '') || '|' || coalesce(h, '');
end $$;
create function f5t.dec(n int, d text, st text, br text, ci text, pr text, op int default 1, actor int default 1) returns jsonb language sql as $$
  select public.doc201_renewal_decide_correction(f5t.sid(n), f5t.uid(actor), f5t.cid(900 + op), d, st, br, ci, pr, em.street, em.barangay, em.city, em.province)
    from public.employees em where em.id = f5t.eid(n) $$;

-- ---- S. structure and privileges ---------------------------------------------------------------------------------------
select ok((select bool_and(c.relrowsecurity) from pg_class c where c.oid in ('public.doc201_renewal_address_approval'::regclass, 'public.doc201_renewal_attempt_cancel'::regclass))
      and not exists (select 1 from pg_policy where polrelid in ('public.doc201_renewal_address_approval'::regclass, 'public.doc201_renewal_attempt_cancel'::regclass)),
  'S1. both tables: RLS on and no policy (a policy would let a session role read a home address)');
select is((select count(*) from pg_publication_tables where schemaname = 'public' and tablename in ('doc201_renewal_address_approval', 'doc201_renewal_attempt_cancel')), 0::bigint,
  'S2. neither table is in a publication (realtime would stream a home address)');
select is((select count(*) from pg_class c, aclexplode(coalesce(c.relacl, acldefault('r', c.relowner))) a
            where c.oid in ('public.doc201_renewal_address_approval'::regclass, 'public.doc201_renewal_attempt_cancel'::regclass)
              and a.grantee not in (c.relowner, (select oid from pg_roles where rolname = 'service_role'))), 0::bigint,
  'S3. relacl names only the owner and service_role (PUBLIC, anon, authenticated hold nothing)');
select is((select count(*) from pg_attribute t, aclexplode(t.attacl) a
            where t.attrelid in ('public.doc201_renewal_address_approval'::regclass, 'public.doc201_renewal_attempt_cancel'::regclass) and t.attacl is not null
              and a.grantee not in ((select relowner from pg_class where oid = t.attrelid), (select oid from pg_roles where rolname = 'service_role'))), 0::bigint,
  'S4. no column privilege for anyone but the owner and service_role (a column grant survives a table revoke)');
select ok(has_table_privilege('service_role', 'public.doc201_renewal_address_approval', 'SELECT') and has_table_privilege('service_role', 'public.doc201_renewal_address_approval', 'INSERT')
      and has_table_privilege('service_role', 'public.doc201_renewal_address_approval', 'UPDATE') and has_table_privilege('service_role', 'public.doc201_renewal_address_approval', 'DELETE')
      and has_table_privilege('service_role', 'public.doc201_renewal_attempt_cancel', 'SELECT') and has_table_privilege('service_role', 'public.doc201_renewal_attempt_cancel', 'INSERT')
      and has_table_privilege('service_role', 'public.doc201_renewal_attempt_cancel', 'DELETE'),
  'S5. ALLOW: service_role holds SELECT / INSERT / UPDATE / DELETE on the check table and SELECT / INSERT / DELETE on the tombstones (one by one)');
select ok(not exists (select 1 from unnest(array['anon', 'authenticated', 'public']) r where has_schema_privilege(r, 'doc201_private', 'USAGE'))
      and has_schema_privilege('service_role', 'doc201_private', 'USAGE'),
  'S6. doc201_private: USAGE for service_role only (a session role could otherwise call the store as a standalone recorder)');
select is((select count(*) from unnest(string_to_array(current_setting('pgrst.db_schemas', true), ',')) s where s = 'doc201_private'), 0::bigint,
  'S7. the private schema is not an API schema (no pgrst.db_schemas entry)');
create temp table f5_fns as
select p.oid, p.oid::regprocedure::text as sig, n.nspname, p.proname, p.prosecdef, p.proconfig
  from pg_proc p join pg_namespace n on n.oid = p.pronamespace
 where (n.nspname = 'doc201_private')
    or (n.nspname = 'public' and p.proname in ('doc201_renewal_claim_approve_checked', 'doc201_renewal_recover_approved_checked', 'doc201_close_already_current_checked',
       'doc201_renewal_revert_claim_checked', 'doc201_renewal_decide_correction', 'doc201_renewal_address_approval_owned', 'doc201_renewal_address_approval_labels',
       'doc201_renewal_address_approval_recovery', 'doc201_renewal_address_waiting'));
grant select on f5_fns to service_role, authenticated, anon;
select is((select count(*) from f5_fns), 13::bigint, 'S8. the inventory: 3 helpers + the trigger function in doc201_private, 8 new public functions and the replaced waiting rule');
select is((select count(*) from f5_fns where prosecdef), 0::bigint,
  'S9. prosecdef = false on every function (a DEFINER wrapper would run the transition with the owner''s rights)');
select is((select count(*) from f5_fns where not ('search_path=public, pg_temp' = any (proconfig))), 0::bigint,
  'S10. search_path = public, pg_temp is pinned on every function');
select is((select count(*) from f5_fns where proname in ('address_check_store', 'address_check_publish', 'address_check_publish_trg', 'doc201_renewal_claim_approve_checked',
    'doc201_renewal_recover_approved_checked', 'doc201_close_already_current_checked', 'doc201_renewal_revert_claim_checked', 'doc201_renewal_decide_correction')
    and not ('lock_timeout=10s' = any (proconfig) and 'statement_timeout=30s' = any (proconfig))), 0::bigint,
  'S11. lock_timeout 10s and statement_timeout 30s on every function that locks or writes (a function without timeouts can hang an approval behind an import)');
select is((select count(*) from f5_fns where has_function_privilege('anon', oid, 'EXECUTE') or has_function_privilege('authenticated', oid, 'EXECUTE')), 0::bigint,
  'S12. effective EXECUTE: no function is executable by anon or authenticated (PUBLIC included)');
select is((select count(*) from f5_fns where not has_function_privilege('service_role', oid, 'EXECUTE')), 0::bigint, 'S13. ALLOW: service_role can execute every function');
select ok((select p.prorettype = 'trigger'::regtype from pg_proc p where p.oid = 'doc201_private.address_check_publish_trg()'::regprocedure)
      and exists (select 1 from pg_trigger t where t.tgrelid = 'public.doc201_renewal_submissions'::regclass and t.tgname = 'doc201_renewal_address_check_publish'
                   and pg_get_triggerdef(t.oid) like '%AFTER UPDATE OF applied_claim_id%FOR EACH ROW WHEN%'),
  'S14. the publish trigger exists: AFTER UPDATE OF applied_claim_id, per row, with a WHEN clause (so ordinary renewal updates never reach it)');

-- DENY by calling: a session role is refused at the schema or the function (42501), under real roles
set local role authenticated;
select throws_ok(q, '42501', null, 'S15. DENY authenticated: ' || split_part(q, '(', 1))
  from unnest(array[
    $q$ select doc201_private.address_check_validate('{}'::jsonb) $q$,
    $q$ select doc201_private.address_check_store(f5t.sid(1), f5t.uid(1), f5t.cid(1), 'claim', '{}'::jsonb, false) $q$,
    $q$ select doc201_private.address_check_publish(f5t.sid(1), f5t.cid(1)) $q$,
    $q$ select public.doc201_renewal_claim_approve_checked(f5t.sid(1), f5t.uid(1), f5t.cid(1), '2031-01-01', '{}'::jsonb) $q$,
    $q$ select public.doc201_renewal_recover_approved_checked(f5t.sid(1), f5t.uid(1), f5t.cid(1), '2031-01-01', '{}'::jsonb) $q$,
    $q$ select public.doc201_close_already_current_checked(f5t.sid(1), f5t.uid(1), f5t.cid(1), '2031-01-01', '2031-01-01', '{}'::jsonb) $q$,
    $q$ select public.doc201_renewal_revert_claim_checked(f5t.sid(1), f5t.cid(1)) $q$,
    $q$ select public.doc201_renewal_decide_correction(f5t.sid(1), f5t.uid(1), f5t.cid(1), 'kept_old', null, null, null, null, null, null, null, null) $q$,
    $q$ select public.doc201_renewal_address_approval_owned(f5t.sid(1)) $q$,
    $q$ select * from public.doc201_renewal_address_approval_labels(array[f5t.sid(1)]) $q$,
    $q$ select * from public.doc201_renewal_address_approval_recovery(f5t.sid(1)) $q$,
    $q$ select * from public.doc201_renewal_address_waiting() $q$]) q;
reset role;
set local role anon;
select throws_ok(q, '42501', null, 'S16. DENY anon: ' || split_part(q, '(', 1))
  from unnest(array[
    $q$ select doc201_private.address_check_validate('{}'::jsonb) $q$,
    $q$ select public.doc201_renewal_claim_approve_checked(f5t.sid(1), f5t.uid(1), f5t.cid(1), '2031-01-01', '{}'::jsonb) $q$,
    $q$ select public.doc201_renewal_revert_claim_checked(f5t.sid(1), f5t.cid(1)) $q$,
    $q$ select * from public.doc201_renewal_address_approval_recovery(f5t.sid(1)) $q$]) q;
reset role;
set local role authenticated;
select throws_ok($$ select count(*) from public.doc201_renewal_address_approval $$, '42501', null, 'S17. DENY authenticated: the check table cannot be read (a session role would read home addresses)');
select throws_ok($$ select count(*) from public.doc201_renewal_attempt_cancel $$, '42501', null, 'S17b. DENY authenticated: the tombstones cannot be read');
reset role;

-- ---- V. validation: constants only, before any DML --------------------------------------------------------------------------
create function f5t.v(chk jsonb) returns text language sql as $$ select f5t.err(format('select doc201_private.address_check_validate(%L::jsonb)', chk)) $$;
set local role service_role;
select is(f5t.v('{"check":"matches","via_bulk":"true","expected_street":null,"expected_barangay":null,"expected_city":null,"expected_province":null}'),
  '22023|doc201_address_bad_type||', 'V1. via_bulk given as the string "true" is a type error (a truthy string must never become the bulk flag), constant message, no DETAIL / HINT');
select is(f5t.v('{"check":"matches","via_bulk":false,"expected_street":null,"expected_barangay":null,"expected_province":null}'),
  '22023|doc201_address_bad_check||', 'V2. a missing expected_city key is refused (a half-built payload must not compare against "no city on file")');
select is(f5t.v('{"check":"approved","via_bulk":false,"expected_street":null,"expected_barangay":null,"expected_city":null,"expected_province":null}'),
  '22023|doc201_address_bad_check||', 'V3. an unknown check kind is refused');
select is(f5t.v('{"via_bulk":false}'), '22023|doc201_address_bad_check||', 'V4. a missing kind is refused');
select is(f5t.v('{"check":"matches","via_bulk":false,"expected_street":null,"expected_barangay":null,"expected_city":null,"expected_province":null,"street":"x"}'),
  '22023|doc201_address_unexpected_typed||', 'V5. an address typed on a matches is refused (the tick and the typing exclude each other)');
select is(f5t.v('{"check":"corrected","via_bulk":true,"street":"x","barangay":null,"city":"c","province":null,"expected_street":null,"expected_barangay":null,"expected_city":null,"expected_province":null}'),
  '22023|doc201_address_bulk_corrected||', 'V6. a correction through bulk approve is refused');
select is(f5t.v('{"check":"corrected","via_bulk":false,"street":"x","barangay":null,"city":"  ","province":null,"expected_street":null,"expected_barangay":null,"expected_city":null,"expected_province":null}'),
  '22023|doc201_address_city_required||', 'V7. a blank city is refused');
select is(f5t.v(jsonb_build_object('check', 'corrected', 'via_bulk', false, 'street', 'zz-secret-street' || chr(7), 'barangay', null, 'city', 'c', 'province', null,
    'expected_street', null, 'expected_barangay', null, 'expected_city', null, 'expected_province', null)),
  '22023|doc201_address_bad_chars||', 'V8. a control character is refused, and the error carries no typed text');
select is(f5t.v(jsonb_build_object('check', 'corrected', 'via_bulk', false, 'street', repeat('S', 201), 'barangay', null, 'city', 'c', 'province', null,
    'expected_street', null, 'expected_barangay', null, 'expected_city', null, 'expected_province', null)),
  '22023|doc201_address_too_long||', 'V9. a 201-character street is refused (the limit is 200)');
select is(f5t.v(jsonb_build_object('check', 'corrected', 'via_bulk', false, 'street', 's', 'barangay', null, 'city', repeat('C', 101), 'province', null,
    'expected_street', null, 'expected_barangay', null, 'expected_city', null, 'expected_province', null)),
  '22023|doc201_address_too_long||', 'V10. a 101-character city is refused (the limit is 100)');
select is(f5t.v(jsonb_build_object('check', 'corrected', 'via_bulk', false, 'street', 's', 'barangay', null, 'city', 'c', 'province', null,
    'expected_street', 5, 'expected_barangay', null, 'expected_city', null, 'expected_province', null)),
  '22023|doc201_address_bad_type||', 'V11. a number where an address string belongs is refused');
select ok(f5t.err(format('select doc201_private.address_check_validate(%L::jsonb)', f5t.c(7, 'zz-secret-street', 'b', '   ', 'p'))) not like '%zz-secret%',
  'V12. a refused correction never echoes the typed street in the message, DETAIL or HINT (a CHECK violation would carry the whole row)');
select throws_ok($$ select public.doc201_renewal_claim_approve_checked(null, f5t.uid(1), f5t.cid(1), '2031-01-01', '{}'::jsonb) $$, '22023', 'doc201_address_missing_argument',
  'V13. a NULL submission is a constant 22023');
select throws_ok($$ select public.doc201_renewal_claim_approve_checked(f5t.sid(1), f5t.uid(1), null, '2031-01-01', f5t.m(1)) $$, '22023', 'doc201_address_missing_argument',
  'V14. a NULL claim id is refused outright (a NULL attempt must never reach the replay comparison)');

-- ---- direct CHECKs on the table (the backstop; input paths raise the constants above first) ---------------------------------
reset role;
select f5t.sub(50);
create function f5t.ins(cols text, vals text) returns void language plpgsql as $$
begin
  execute format('insert into public.doc201_renewal_address_approval (submission_id, checked_by, checked_at, attempt_id, %s) values (%L, %L, now(), %L, %s)',
    cols, f5t.sid(50), f5t.uid(1), f5t.cid(50), vals);
end $$;
set local role service_role;
select throws_ok($$ select f5t.ins('approver_check, transition, via_bulk, new_city', $v$ 'matches', 'claim', false, 'x' $v$) $$, '23514', null, 'K1. CHECK: a matches that stores an address (the baseline is only compared)');
select throws_ok($$ select f5t.ins('approver_check, transition, via_bulk', $v$ 'corrected', 'claim', false $v$) $$, '23514', null, 'K2. CHECK: a correction without a city');
select throws_ok($$ select f5t.ins('approver_check, transition, via_bulk, new_city', $v$ 'corrected', 'claim', true, 'c' $v$) $$, '23514', null, 'K3. CHECK: a correction through bulk approve');
select throws_ok($$ select f5t.ins('approver_check, transition, via_bulk, new_city, published_at, address_decision', $v$ 'corrected', 'claim', false, 'c', now(), 'kept_old' $v$) $$, '23514', null,
  'K4. CHECK: a half-stamped decision (decision without actor, time and op)');
select throws_ok($$ select f5t.ins('approver_check, transition, via_bulk, new_city, address_decision, address_decided_by, address_decided_at, address_decision_op',
  format($v$ 'corrected', 'claim', false, 'c', 'kept_old', %L, now(), %L $v$, f5t.uid(1), f5t.cid(1))) $$, '23514', null, 'K5. CHECK: a decision on a PRIVATE row (a provisional row can never be decided)');
select throws_ok($$ select f5t.ins('approver_check, transition, via_bulk', $v$ 'matches', 'recover', false $v$) $$, '23514', null, 'K6. CHECK: a recovery / close row that is not published');
select throws_ok($$ select f5t.ins('approver_check, transition, via_bulk, new_city, published_at, address_decision, address_decided_by, address_decided_at, address_decision_op, from_street',
  format($v$ 'corrected', 'claim', false, 'c', now(), 'kept_old', %L, now(), %L, 'x' $v$, f5t.uid(1), f5t.cid(1))) $$, '23514', null, 'K7. CHECK: a decided pair on a kept_old decision');
select throws_ok($$ select f5t.ins('approver_check, transition, via_bulk, new_city, new_street', format($v$ 'corrected', 'claim', false, 'c', %L $v$, repeat('S', 201))) $$, '23514', null,
  'K8. CHECK: a 201-character typed street');
select lives_ok($$ select f5t.ins('approver_check, transition, via_bulk, old_street, new_city, new_street',
  format($v$ 'corrected', 'claim', false, %L, 'c', %L $v$, repeat('H', 250), repeat('S', 200))) $$,
  'K9. ALLOW: a 250-character OLD street (history is unbounded) beside a 200-character new street');
select throws_ok($$ select f5t.ins('approver_check, transition, via_bulk, from_street', $v$ 'matches', 'claim', false, 'x' $v$) $$, '23514', null,
  'K10. CHECK: a decided pair on an UNDECIDED row (a NULL decision made the pair rule evaluate to NULL, which a CHECK accepts: home-address text on a match)');
reset role;
delete from public.doc201_renewal_address_approval where submission_id = f5t.sid(50);

-- ---- C. the checked claim (#4) ------------------------------------------------------------------------------------------------
set local role service_role;
select f5t.sub(1);
select is(f5t.claim(1, 1, f5t.m(1)) ->> 'status', 'ok', 'C1. a matches check claims the submission');
select is(f5t.st(1), 'approved/' || f5t.cid(1) || '/' || f5t.uid(1), 'C1b. ... status approved, claim_id and decided_by set');
select ok((select r.checked_at = s.decided_at and r.transition = 'claim' and r.published_at is null and r.attempt_id = f5t.cid(1)
             and r.approver_check = 'matches' and not r.via_bulk and r.checked_by = f5t.uid(1)
             and num_nonnulls(r.old_street, r.old_barangay, r.old_city, r.old_province, r.new_street, r.new_barangay, r.new_city, r.new_province) = 0
             from public.doc201_renewal_address_approval r join public.doc201_renewal_submissions s on s.id = r.submission_id where r.submission_id = f5t.sid(1)),
  'C2. exactly one PRIVATE row (transition claim, published_at NULL, checked_at = decided_at) and a matches stores NO address (the baseline is only compared; storing it would trip the matches CHECK, whose error would carry the address)');
select is(f5t.audits(1), 0::bigint, 'C3. no audit row at claim time (a claim that never applies must leave no trace in the log)');
select f5t.sub(2); select f5t.sub(3); select f5t.sub(4); select f5t.sub(5);
update public.employees set street = 'pgtap 2 HR-Changed St' where id = f5t.eid(2);
select throws_ok(format($q$ select public.doc201_renewal_claim_approve_checked(%L, %L, %L, '2031-01-01', %L::jsonb) $q$, f5t.sid(2), f5t.uid(1), f5t.cid(2),
  (f5t.m(2) || jsonb_build_object('expected_street', 'pgtap 2 Old St'))), 'P0001', 'doc201_address_changed',
  'C4. a stale on-file address (HR changed it after the approver looked) refuses the claim');
select is(f5t.st(2) || '/' || f5t.rows(2) || '/' || f5t.audits(2), 'pending/-/-/0/0', 'C4b. ... the submission stays pending, no row, no audit (the claim rolled back with the refusal)');
insert into public.doc201_renewal_address (submission_id, address_check, proposed_street, proposed_city, address_on_file_hash)
values (f5t.sid(3), 'different', 'pgtap 3 Elsewhere', 'Pgtap New City', repeat('a', 64));
select throws_ok(format($q$ select f5t.claim(3, 3, %L::jsonb) $q$, f5t.m(3)), 'P0001', 'doc201_address_check_refused', 'C5. a submission whose upload proposed a different address is the F4 flow, never an approver check');
select is(f5t.st(3) || '/' || f5t.rows(3), 'pending/-/-/0', 'C5b. ... and stays pending with no row');
select f5t.sub(59);
select is(f5t.err(format($q$ select f5t.claim(59, 59, %L::jsonb) $q$, f5t.m(59))), 'P0001|doc201_address_check_refused||none_on_file',
  'C6. "matches" with nothing on file is refused (the approver must type the address), for the reason none_on_file (constant HINT, no address)');
select is(f5t.err(format($q$ select f5t.claim(4, 4, %L::jsonb) $q$, f5t.c(4, 'pgtap  4   Old St', 'Old Brgy 4', 'Pgtap Old City', 'Old Prov'))), 'P0001|doc201_address_check_refused||same_as_on_file',
  'C7. a typed address equal to the one on file (after whitespace collapse) is refused: it must be ticked as a match instead');
select is(f5t.claim(5, 5, f5t.c(5)) ->> 'status', 'ok', 'C8. a correction claims');
select ok((select r.old_street = 'pgtap 5 Old St' and r.new_street = 'pgtap 7 New Ave' and r.new_city = 'Pgtap New City' and r.old_city = 'Pgtap Old City'
             from public.doc201_renewal_address_approval r where r.submission_id = f5t.sid(5)),
  'C8b. ... and stores the on-file baseline (old_*) and the typed address (new_*), cleaned');
select f5t.sub(6); update public.doc201_renewal_submissions set status = 'approved', decided_by = f5t.uid(3), decided_at = now() where id = f5t.sid(6);
select is(f5t.claim(6, 6, f5t.m(6)) ->> 'status', 'already_decided', 'C9. the loser of the claim gets already_decided');
select is(f5t.rows(6) || '/' || f5t.audits(6), '0/0', 'C9b. ... and records nothing (a loser must leave no check row)');
-- a dead earlier attempt: a private row on a pending submission (a hand-repaired stuck claim)
select f5t.sub(7);
reset role;
insert into public.doc201_renewal_address_approval (submission_id, approver_check, transition, checked_by, checked_at, via_bulk, attempt_id)
values (f5t.sid(7), 'matches', 'claim', f5t.uid(1), now(), false, f5t.cid(700));
set local role service_role;
select is(f5t.claim(7, 7, f5t.m(7)) ->> 'status', 'ok', 'C10. a dead private row of an earlier attempt does not block the next approval (a hand-repaired stuck claim blocking every later approval)');
select is((select attempt_id::text from public.doc201_renewal_address_approval where submission_id = f5t.sid(7)), f5t.cid(7)::text, 'C10b. ... it is replaced by the new attempt''s row');
select f5t.sub(8);
select is(f5t.claim(8, 8, f5t.c(8, repeat('S', 150), 'b', 'Pgtap New City', 'p')) ->> 'status', 'ok', 'C11. ALLOW: a valid 150-character typed street');
select f5t.sub(60);
-- the legacy lost-response state: a pending submission whose apply already committed (a durable event row)
select f5t.sub(35); select f5t.ev(35);
select is(f5t.claim(35, 35, f5t.m(35)) ->> 'status', 'already_applied', 'C13. a pending submission with a committed renewal event is NOT claimable (a second claim would let a second apply rewrite the record and append a second event)');
select is(f5t.st(35) || '/' || f5t.rows(35) || '/' || f5t.audits(35), 'pending/-/-/0/0', 'C13b. ... and nothing changes: still pending, no row, no audit');
-- only an address document carries the check (twin of ADDRESS_DOC_KEYS in lib/doc201/renewal-address.ts)
select f5t.subt(39, 'pgtap_f5_b');
select is(f5t.err(format($q$ select f5t.claim(39, 39, %L::jsonb) $q$, f5t.c(39))), 'P0001|doc201_address_check_refused||not_address_document',
  'C14. a correction on a document that is not an address document is refused (it could otherwise reach the employee''s address through Decide)');
select is(f5t.st(39) || '/' || f5t.rows(39) || '/' || f5t.addr(39), 'pending/-/-/0/pgtap 39 Old St|Old Brgy 39|Pgtap Old City|Old Prov', 'C14b. ... the submission stays pending, no row, the employee address unchanged');
select f5t.subt(49, 'security_license');
select is(f5t.claim(49, 49, f5t.m(49)) ->> 'status', 'ok', 'C15. ALLOW: the licence (security_license, the lesc upload key) carries the check');
select is(f5t.claim(60, 60, f5t.c(60, 'pgtap 60 Fixed St')) ->> 'status', 'ok', 'C12. a correction of a 250-character historical street on file is accepted');
select is((select char_length(old_street) from public.doc201_renewal_address_approval where submission_id = f5t.sid(60)), 250, 'C12b. ... and old_street keeps the 250 characters whole (old_* is unbounded)');

-- ---- P. publication ------------------------------------------------------------------------------------------------------
select f5t.sub(10);
select f5t.claim(10, 10, f5t.c(10));
select ok(not f5t.owned(10) and not exists (select 1 from public.doc201_renewal_address_approval_labels(array[f5t.sid(10)]))
      and not f5t.waits(10) and not exists (select 1 from public.doc201_renewal_address_waiting_among(array[f5t.sid(10)]))
      and f5t.audits(10) = 0, 'P1. window before apply: not owned, no label, not waiting (waiting and waiting_among), no audit (a provisional row must be invisible everywhere)');
select is(f5t.dec(10, 'applied', 'pgtap 7 New Ave', 'New Brgy', 'Pgtap New City', 'New Prov') ->> 'status', 'not_decidable', 'P2. ... and a decision on it is not_decidable (Decide must never act on a claim that may still be reverted)');
select lives_ok($$ select f5t.apl(10, 10) $$, 'P3. the winning apply commits');
select ok(f5t.pub(10) and f5t.owned(10), 'P4. apply published the row (published_at set) and it is owned');
select is(f5t.audits(10), 1::bigint, 'P5. exactly ONE audit row, written by the trigger inside apply''s transaction');
select ok((select a.metadata ?& array['submissionId', 'employeeId', 'check', 'viaBulk'] and a.metadata::text not like '%New Ave%' and a.metadata::text not like '%Old St%'
             and a.actor_email = 'f5-admin@pgtap.invalid' and a.actor_role = 'admin' and a.actor_id = f5t.uid(1)
             from public.audit_log a where a.action = 'doc201_renewal.address_check' and a.resource_id = f5t.sid(10)::text),
  'P6. the audit row carries submissionId, employeeId, check, viaBulk and NO address text; actor email is the lowercased profiles.email, role admin');
select ok(f5t.waits(10) and exists (select 1 from public.doc201_renewal_address_waiting_among(array[f5t.sid(10)])), 'P7. a published, undecided correction is now waiting (the one rule, both reads)');
-- unsuccessful copy: the app reverts through #7
select f5t.sub(11);
select f5t.claim(11, 11, f5t.c(11));
select is(f5t.revert(11, 11), 'reverted', 'P8. failed copy: the revert answers reverted');
select is(f5t.st(11) || '/' || f5t.rows(11) || '/' || f5t.tomb(11) || '/' || f5t.audits(11), 'pending/-/-/0/1/0', 'P8b. ... pending again, the row gone, the attempt tombstoned, 0 audit rows');
-- failed apply: the apply raises claim_lost (wrong expiry); the row stays private; the revert then cleans up
select f5t.sub(12);
select f5t.claim(12, 12, f5t.m(12));
select throws_ok($$ select f5t.apl(12, 12, 1, '2032-02-02') $$, 'P0001', 'doc201_claim_lost', 'P9. failed apply: an apply with the wrong expiry raises claim_lost');
select ok(not f5t.pub(12) and f5t.audits(12) = 0, 'P9b. ... the row stays private and there is no audit row');
select is(f5t.revert(12, 12), 'reverted', 'P9c. ... and the revert then answers reverted');
-- retry after a failed attempt: ONE audit row in total, the retry's check is the label
select f5t.sub(13);
select f5t.claim(13, 13, f5t.m(13));
select f5t.revert(13, 13);
select f5t.claim(13, 14, f5t.c(13));
select f5t.apl(13, 14);
select is(f5t.audits(13), 1::bigint, 'P10. a retry after a reverted attempt writes ONE audit row in total (not one per attempt)');
select is((select approver_check from public.doc201_renewal_address_approval_labels(array[f5t.sid(13)])), 'corrected', 'P10b. ... and the label is the retry''s check');
-- super-admin actor role, and the service_role (not the owner) can fire the trigger
select f5t.sub(14);
select f5t.claim(14, 14, f5t.m(14), 2);
select f5t.apl(14, 14, 2);
select is((select actor_role from public.audit_log where action = 'doc201_renewal.address_check' and resource_id = f5t.sid(14)::text), 'super_admin',
  'P11. a super-admin approval is audited as super_admin (not recorded as admin)');
select f5t.sub(15);
select f5t.claim(15, 15, f5t.m(15));
update public.doc201_renewal_submissions set claim_id = null, applied_claim_id = f5t.cid(15) where id = f5t.sid(15);
select ok(f5t.pub(15) and f5t.audits(15) = 1, 'P12. ALLOW: a plain service_role UPDATE of applied_claim_id fires the trigger and publishes (the trigger chain needs no owner rights)');
-- INERT on the live path: a plain unchecked claim with no T1 row
select f5t.sub(16);
update public.doc201_renewal_submissions set status = 'approved', claim_id = f5t.cid(16), approved_expiry = '2031-01-01', decided_by = f5t.uid(1), decided_at = now() where id = f5t.sid(16);
select lives_ok($$ select f5t.apl(16, 16) $$, 'P13. INERT: the apply of a plain unchecked claim (no check row) succeeds');
select is(f5t.st(16) || '/' || f5t.rows(16) || '/' || f5t.audits(16) || '/' || (select (applied_claim_id = f5t.cid(16))::text from public.doc201_renewal_submissions where id = f5t.sid(16)),
  'approved/-/' || f5t.uid(1) || '/0/0/true', 'P13b. ... approved, applied_claim_id set, 0 check rows and 0 address_check audit rows (the trigger must not break or audit every renewal approval from the day it applies)');
-- an HR address edit between the claim and the apply: the apply fails, nothing is published or audited, the claim stays revertible
select f5t.sub(38);
select f5t.claim(38, 38, f5t.m(38));
update public.employees set street = 'pgtap 38 HR-Moved St' where id = f5t.eid(38);
select throws_ok($$ select f5t.apl(38, 38) $$, 'P0001', 'doc201_address_changed_before_apply',
  'P15. a "matches" claimed against address A cannot be published once HR committed address B before the apply (a "matches" keeps no address, so the claim''s fingerprint is the only baseline)');
select ok(not f5t.pub(38) and f5t.audits(38) = 0 and (select applied_claim_id is null and claim_id = f5t.cid(38) from public.doc201_renewal_submissions where id = f5t.sid(38)),
  'P15b. ... the failed apply left 0 audit rows, an unpublished row and the claim intact');
select is(f5t.revert(38, 38), 'reverted', 'P15c. ... and the claim is still revertible, so the approver can look at the new address and approve again');
reset role;
-- a session role cannot fire the trigger: its UPDATE changes nothing (RLS keeps only a SELECT policy) and publishes nothing
select f5t.sub(17);
set local role service_role;
select f5t.claim(17, 17, f5t.m(17));
set local role authenticated;
with u as (update public.doc201_renewal_submissions set applied_claim_id = f5t.cid(17) where id = f5t.sid(17) returning 1)
select is((select count(*) from u), 0::bigint, 'P14. DENY: an authenticated UPDATE of applied_claim_id matches no row (a session role could forge "applied" and fire the publish trigger)');
reset role;
select ok(not f5t.pub(17) and (select applied_claim_id is null from public.doc201_renewal_submissions where id = f5t.sid(17)), 'P14b. ... the row stays private and unapplied');

-- ---- R. replay: a lost-response redelivery of the SAME attempt ---------------------------------------------------------------------
set local role service_role;
select is(f5t.claim(10, 10, f5t.c(10)) ->> 'status', 'ok', 'R1. an identical redelivery of a published claim answers ok');
select is(f5t.claim(10, 10, f5t.c(10)) ->> 'replay', 'true', 'R1b. ... flagged replay');
select is(f5t.rows(10) || '/' || f5t.audits(10), '1/1', 'R1c. ... with no new row and no second audit row');
select is(f5t.claim(10, 10, f5t.c(10), 3) ->> 'status', 'already_decided', 'R2. the same attempt from ANOTHER actor is already_decided (nobody else can replay an approval)');
select is(f5t.claim(10, 10, f5t.c(10, 'pgtap 7 Other Ave')) ->> 'status', 'already_decided', 'R3. the same attempt with a changed typed street is already_decided');
select is(f5t.claim(10, 99, f5t.c(10)) ->> 'status', 'already_decided', 'R4. a NEW attempt on a decided submission is already_decided');
select is(f5t.recover(10, 10, f5t.c(10)) ->> 'status', 'already_decided', 'R5. another transition with the same attempt id is already_decided');
select is(f5t.rows(10) || '/' || f5t.audits(10), '1/1', 'R5b. ... and nothing was written by any of the refusals');
select is(f5t.claim(14, 14, f5t.m(14), 2) ->> 'replay', 'true', 'R6. a super-admin''s identical redelivery of a matches is a replay too');
select is(public.doc201_renewal_claim_approve_checked(f5t.sid(10), f5t.uid(1), f5t.cid(10), '2032-01-01'::date, f5t.c(10)) ->> 'status', 'already_decided',
  'R7. the same attempt, actor and check with a CHANGED expiry is not a replay (the stored expiry stays 2031, so the apply would raise claim_lost on a claim the app was told was ok)');
select is(f5t.claim(14, 14, f5t.m(14, true), 2) ->> 'status', 'already_decided', 'R6b. ... but the same attempt claiming "via bulk" is not the same input: already_decided');
select is(f5t.claim(14, 14, f5t.m(14) || jsonb_build_object('expected_street', 'pgtap 14 Other St'), 2) ->> 'status', 'already_decided',
  'R8. the same attempt, actor, expiry and bulk flag claiming "matches" against a DIFFERENT expected address is not a replay (a matches image carries no address, so only the claim''s fingerprint tells A from B; a replay ok would let apply publish a match the approver asserted against B while the employee lives at A)');

-- ---- T. revert and tombstone ----------------------------------------------------------------------------------------------
select f5t.sub(20);
select is(f5t.revert(20, 20), 'cancelled', 'T1. revert before the delayed claim: #7 on a still-pending submission answers cancelled');
select is(f5t.tomb(20)::text, '1', 'T1b. ... and tombstones the attempt');
select is(f5t.claim(20, 20, f5t.c(20)) ->> 'status', 'cancelled', 'T2. the delayed claim of that attempt is refused (cancelled), never landing after its own revert');
select is(f5t.st(20) || '/' || f5t.rows(20), 'pending/-/-/0', 'T2b. ... the submission stays pending, no row');
select f5t.sub(21);
select f5t.claim(21, 21, f5t.c(21));
select is(f5t.revert(21, 21), 'reverted', 'T3. redelivery after revert: #4 ok, then #7 reverted');
select is(f5t.claim(21, 21, f5t.c(21)) ->> 'status', 'cancelled', 'T3b. ... the same claim id redelivered is cancelled (not a second claim)');
select is(f5t.st(21) || '/' || f5t.rows(21), 'pending/-/-/0', 'T3c. ... pending, no row');
select is(f5t.revert(21, 21), 'cancelled', 'T3d. a repeated revert answers from the tombstone (no live claim of this attempt remains)');
select is(f5t.tomb(21)::text, '1', 'T3e. ... without a second tombstone');
select is(f5t.revert(10, 10), 'applied', 'T4. after apply consumed the claim, #7 answers applied');
select is(f5t.pub(10)::text || '/' || f5t.tomb(10), 'true/0', 'T4b. ... touching nothing: the published row stays and NO tombstone is written');
select is(f5t.claim(10, 10, f5t.c(10)) ->> 'replay', 'true', 'T4c. ... so a redelivered #4 of that applied attempt is ok + replay (an applied tombstone would turn a lost response into cancelled)');
-- hand repair of a stuck claim
select f5t.sub(22);
select f5t.claim(22, 22, f5t.c(22, 'pgtap 22 Typed Rd'));
select is(f5t.revert(22, 22), 'reverted', 'T5. hand repair: #7 on a stuck approved claim reverts it');
select is(f5t.rows(22) || '/' || f5t.tomb(22), '0/1', 'T5b. ... deletes the private row, typed address included, and tombstones the attempt');
-- copy failure -> revert -> import: the importer's pending close
select f5t.sub(23);
select f5t.claim(23, 23, f5t.c(23));
select f5t.revert(23, 23);
update public.doc201_renewal_submissions set status = 'confirmed_by_import', decided_at = now() where id = f5t.sid(23) and status = 'pending';
select ok(not f5t.owned(23) and not f5t.waits(23) and not exists (select 1 from public.doc201_renewal_address_approval_labels(array[f5t.sid(23)])),
  'T6. copy failure -> revert -> import: the confirmed submission has no check row, is not waiting and has no label');
select is(f5t.dec(23, 'applied', 'x', 'y', 'Pgtap New City', 'z') ->> 'status', 'no_approval_row', 'T6b. ... and Decide answers no_approval_row (the row was deleted by the revert)');
-- revert -> reject / reopen
select f5t.sub(24);
select f5t.claim(24, 24, f5t.c(24));
select f5t.revert(24, 24);
update public.doc201_renewal_submissions set status = 'rejected' where id = f5t.sid(24);
select ok(not f5t.owned(24) and not f5t.waits(24), 'T7. revert -> reject: nothing owned, nothing waiting');
update public.doc201_renewal_submissions set status = 'pending' where id = f5t.sid(24);
select ok(not f5t.owned(24) and not f5t.waits(24) and f5t.rows(24) = 0, 'T7b. ... and after a reopen too');
-- forged private / published rows on an import-closed submission are never owned (an import close leaves decided_by unset)
select f5t.sub(25);
select f5t.sub(26);
reset role;
insert into public.doc201_renewal_address_approval (submission_id, approver_check, transition, checked_by, checked_at, via_bulk, attempt_id, new_city)
values (f5t.sid(25), 'corrected', 'claim', f5t.uid(1), now(), false, f5t.cid(25), 'Pgtap New City');
insert into public.doc201_renewal_address_approval (submission_id, approver_check, transition, checked_by, checked_at, published_at, via_bulk, attempt_id, new_city)
values (f5t.sid(26), 'corrected', 'claim', f5t.uid(1), now(), now(), false, f5t.cid(26), 'Pgtap New City');
update public.doc201_renewal_submissions set status = 'confirmed_by_import', decided_at = now() where id in (f5t.sid(25), f5t.sid(26));
set local role service_role;
select ok(not f5t.owned(25) and not f5t.owned(26) and not f5t.waits(25) and not f5t.waits(26),
  'T8. a forged private row, and a published row, on an import-closed submission are not owned and not waiting (checked_by = decided_by fails: the import sets no decided_by)');
-- a published, otherwise owned row on a document that is not an address document is never owned (waiting, labels and Decide all read this predicate)
select f5t.subt(54, 'pgtap_f5_b');
reset role;
update public.doc201_renewal_submissions set status = 'approved', decided_by = f5t.uid(1), decided_at = now() where id = f5t.sid(54);
insert into public.doc201_renewal_address_approval (submission_id, approver_check, transition, checked_by, checked_at, published_at, via_bulk, attempt_id, new_city)
values (f5t.sid(54), 'corrected', 'claim', f5t.uid(1), now(), now(), false, f5t.cid(54), 'Pgtap New City');
set local role service_role;
select ok(not f5t.owned(54) and not f5t.waits(54) and not exists (select 1 from public.doc201_renewal_address_approval_labels(array[f5t.sid(54)])),
  'T9. a published correction on a non-address document is not owned, not waiting and has no label (the approval itself is otherwise valid)');

-- ---- Q. recovery (#5) and the checked close (#6) -----------------------------------------------------------------------------------
select f5t.sub(30);
select is(f5t.recover(30, 30, f5t.m(30)) ->> 'status', 'no_event', 'Q1. recovery without the durable event row answers no_event');
select is(f5t.st(30) || '/' || f5t.rows(30) || '/' || f5t.audits(30), 'pending/-/-/0/0', 'Q1b. ... and changes nothing');
select f5t.ev(30);
select is(f5t.recover(30, 30, f5t.m(30)) ->> 'status', 'ok', 'Q2. recovery with the event row approves the submission');
select ok(f5t.pub(30) and f5t.owned(30) and (select transition = 'recover' from public.doc201_renewal_address_approval where submission_id = f5t.sid(30)) and f5t.audits(30) = 1,
  'Q2b. ... in ONE transaction: a PUBLISHED row, owned, and ONE audit row (recovery has no later apply to publish it)');
select ok((select a.actor_email = 'f5-admin@pgtap.invalid' and a.actor_role = 'admin' from public.audit_log a where a.resource_id = f5t.sid(30)::text and a.action = 'doc201_renewal.address_check'),
  'Q2c. as service_role the audit actor comes from profiles (an auth.users join would raise 42501 and turn every recovery into "check unavailable")');
select is(f5t.recover(30, 30, f5t.m(30)) ->> 'replay', 'true', 'Q3. an identical redelivery of the recovery is ok + replay');
select is(f5t.recover(30, 31, f5t.m(30)) ->> 'status', 'already_decided', 'Q3b. a second recovery with a new attempt is already_decided');
select is(f5t.rows(30) || '/' || f5t.audits(30), '1/1', 'Q3c. ... one row, one audit row');
select is(f5t.recover(30, 30, f5t.m(30) || jsonb_build_object('expected_street', 'pgtap 30 Other St')) ->> 'status', 'already_decided',
  'Q3f. the same attempt and actor asserting a "matches" against a DIFFERENT expected address is not a replay of the recovery (a matches image carries no address, so only the stored fingerprint tells A from B; a replay ok would tell the caller the check against B succeeded)');
-- recovery when the committed event has no new_expiry: the submission's own proposed_expiry is the truth, never the caller's date
select f5t.sub(56);
insert into public.employee_document_events (submission_id, employee_id, document_type_id, kind, new_expiry) values (f5t.sid(56), f5t.eid(56), f5t.ta(), 'renewed', null);
select is(public.doc201_renewal_recover_approved_checked(f5t.sid(56), f5t.uid(1), f5t.cid(56), '2032-01-01'::date, f5t.m(56)) ->> 'status', 'ok', 'Q3d. recovery with a null event expiry is ok');
select is((select approved_expiry from public.doc201_renewal_submissions where id = f5t.sid(56)), '2031-01-01'::date,
  'Q3e. ... and approved_expiry is the submission''s proposed_expiry (2031), not the caller''s p_expiry (2032): a stale or wrong request must not record another date as approved');
select f5t.sub(31); select f5t.ev(31);
update public.employees set city = 'Pgtap HR City' where id = f5t.eid(31);
select throws_ok(format($q$ select f5t.recover(31, 31, %L::jsonb) $q$, f5t.m(31) || jsonb_build_object('expected_city', 'Pgtap Old City')), 'P0001', 'doc201_address_changed',
  'Q4. a refused check refuses the recovery');
select is(f5t.st(31) || '/' || f5t.rows(31), 'pending/-/-/0', 'Q4b. ... and the submission stays pending (recovery without a check would leave an approved address document unchecked)');
-- checked close
select f5t.sub(32); select f5t.rec(32);
select is(f5t.close(32, 32, f5t.c(32)) ->> 'status', 'ok', 'Q5. the already-current close with a check closes');
select ok((select s.status = 'confirmed_by_import' and s.decided_by = f5t.uid(1) from public.doc201_renewal_submissions s where s.id = f5t.sid(32)) and f5t.pub(32) and f5t.owned(32) and f5t.audits(32) = 1
      and (select actor_email = 'f5-admin@pgtap.invalid' from public.audit_log where resource_id = f5t.sid(32)::text and action = 'doc201_renewal.address_check'),
  'Q5b. ... confirmed_by_import with decided_by set, a PUBLISHED owned row and one audit row, written as service_role (profiles email, no auth.users)');
select is(f5t.close(32, 32, f5t.c(32)) ->> 'replay', 'true', 'Q6. an identical redelivery of the close is ok + replay');
select is(f5t.rows(32) || '/' || f5t.audits(32), '1/1', 'Q6b. ... with no second row or audit row');
-- f5t.close sends two DISTINCT dates (effective 2031-01-02, current 2031-01-01 = the record's expiry), so swapping the two stored columns fails Q6/Q6e/Q6f
-- the retry is the SAME attempt, actor and check but a different hard-copy date: the original close sent both dates to doc201_carry_on_close, so a changed one
-- describes another decision and must not be reported as the one that was recorded
select is(public.doc201_close_already_current_checked(f5t.sid(32), f5t.uid(1), f5t.cid(32), '2031-01-03'::date, '2031-01-01'::date, f5t.c(32)) ->> 'status', 'already_decided',
  'Q6e. the same close retried with a changed effective expiry is already_decided, not a replay');
select is(public.doc201_close_already_current_checked(f5t.sid(32), f5t.uid(1), f5t.cid(32), '2031-01-02'::date, '2031-01-03'::date, f5t.c(32)) ->> 'status', 'already_decided',
  'Q6f. ... and with a changed current expiry');
-- a MATCHES close: its image carries no address, so the stored fingerprint is all that tells expected address A from B on a retry
select f5t.sub(57); select f5t.rec(57);
select is(f5t.close(57, 57, f5t.m(57)) ->> 'status', 'ok', 'Q6c. a "matches" close is ok');
select is(f5t.close(57, 57, f5t.m(57) || jsonb_build_object('expected_street', 'pgtap 57 Other St')) ->> 'status', 'already_decided',
  'Q6d. the same attempt and actor closing with a "matches" against a DIFFERENT expected address is not a replay (same fingerprint reason as Q3f)');
select f5t.sub(33); select f5t.rec(33);
select throws_ok(format($q$ select f5t.close(33, 33, %L::jsonb) $q$, f5t.m(33) || jsonb_build_object('expected_street', 'stale')), 'P0001', 'doc201_address_changed',
  'Q7. a stale expected address refuses the close');
select is(f5t.st(33) || '/' || f5t.rows(33) || '/' || f5t.audits(33) || '/' || (select pending_renewal_id = f5t.sid(33) from public.employee_document_records where employee_id = f5t.eid(33)),
  'pending/-/-/0/0/true', 'Q7b. ... the wrapper rolled the close back: submission pending, marker intact, no row, no audit');
select f5t.sub(34);
update public.doc201_renewal_submissions set status = 'approved', decided_by = f5t.uid(3), decided_at = now() where id = f5t.sid(34);
select is(f5t.close(34, 34, f5t.m(34)) ->> 'status', 'already_decided', 'Q8. a submission someone else decided answers the closer''s already_decided');
select is(f5t.rows(34)::text, '0', 'Q8b. ... and records no check');
-- a late revert of a COMPLETED attempt (recovery, close): the published row, the audit and the approval stay
select is(f5t.revert(30, 30) || '/' || f5t.pub(30) || '/' || f5t.rows(30) || '/' || f5t.audits(30) || '/' || f5t.tomb(30) || '/' || f5t.owned(30), 'applied/true/1/1/0/true',
  'Q9. a late revert of a recovery attempt touches nothing (it used to delete the published check and tombstone the attempt, leaving an approved submission with no check)');
select is(f5t.revert(32, 32) || '/' || f5t.pub(32) || '/' || f5t.rows(32) || '/' || f5t.audits(32) || '/' || f5t.tomb(32) || '/' || f5t.owned(32), 'applied/true/1/1/0/true',
  'Q10. a late revert of an already-current close attempt touches nothing either');
-- the recovery records the expiry of the applied document, not the caller's
select f5t.sub(36);
insert into public.employee_document_events (submission_id, employee_id, document_type_id, kind, new_expiry) values (f5t.sid(36), f5t.eid(36), f5t.ta(), 'renewed', '2033-01-01');
select is(public.doc201_renewal_recover_approved_checked(f5t.sid(36), f5t.uid(1), f5t.cid(36), '2032-01-01'::date, f5t.m(36)) ->> 'status', 'ok', 'Q11. recovery with another expiry than the event still recovers');
select is((select approved_expiry::text from public.doc201_renewal_submissions where id = f5t.sid(36)), '2033-01-01',
  'Q11b. ... and approved_expiry is the event''s new_expiry (2033), which wins over both the proposal (2031) and the caller''s p_expiry (2032): a caller date would show a false hard-copy mismatch');

-- ---- D. decide a correction (#8) -----------------------------------------------------------------------------------------------
select f5t.published_correction(40);
update public.employees set latitude = 10.5, longitude = 120.5, geocode_precision = 'rooftop', geocoded_at = now() where id = f5t.eid(40);
select is(f5t.dec(40, 'applied', 'pgtap 7 New Ave', 'New Brgy', 'pgtap  new city', 'New Prov', 1) ->> 'status', 'applied', 'D1. applying the approver''s correction saves it');
select is(f5t.addr(40), 'pgtap 7 New Ave|New Brgy|Pgtap New City|New Prov', 'D1b. ... with the canonical city label (a free-text spelling never reaches the employee)');
select ok((select latitude is null and longitude is null and geocode_precision is null and geocoded_at is null from public.employees where id = f5t.eid(40)),
  'D1c. a real change clears the home pin (a stale pin would keep feeding the Fit distance)');
select ok((select r.address_decision = 'applied' and r.address_decided_by = f5t.uid(1) and r.address_decision_op = f5t.cid(901)
             and r.from_street = 'pgtap 40 Old St' and r.from_city = 'Pgtap Old City' and r.to_street = 'pgtap 7 New Ave' and r.to_city = 'Pgtap New City' and r.new_street = 'pgtap 7 New Ave'
             from public.doc201_renewal_address_approval r where r.submission_id = f5t.sid(40)),
  'D1d. the decision, actor, per-call op and the decided pair (from the old address to the saved one) are stamped; the typed new_* is untouched');
select is((select last_accessibility_at::text from public.profiles where id = f5t.uid(4)), '2026-01-01 00:00:00+00', 'D1e. the Accessibility stamp is untouched (the approver''s check is not an Accessibility confirmation)');
select is(f5t.dec(40, 'applied', 'pgtap 7 New Ave', 'New Brgy', 'Pgtap New City', 'New Prov', 2) ->> 'status', 'already_decided', 'D2. a second call is already_decided and does not rewrite the employee');
select is(f5t.dec(40, 'kept_old', null, null, null, null, 2) ->> 'status', 'already_decided_other', 'D2b. the opposite choice is already_decided_other');
-- province-only change keeps the pin; edited decide stores the edited value in to_*, keeps the typed new_*; alias city
select f5t.published_correction(41, 'pgtap 41 Typed Rd', 'Pgtap New City');
update public.employees set street = 'pgtap 41 Typed Rd', barangay = 'New Brgy', city = 'Pgtap New City', province = 'Old Prov', latitude = 9.5, longitude = 119.5, geocode_precision = 'rooftop', geocoded_at = now()
 where id = f5t.eid(41);
update public.doc201_renewal_address_approval set old_street = 'pgtap 41 Typed Rd', old_province = 'Old Prov', old_barangay = 'New Brgy', old_city = 'Pgtap New City' where submission_id = f5t.sid(41);
select is(f5t.dec(41, 'applied', 'pgtap 41 Typed Rd', 'New Brgy', 'Pgtap New City', 'Edited Prov', 1) ->> 'status', 'applied', 'D3. an edited decision saves the decider''s value');
select ok((select latitude = 9.5 and longitude = 119.5 from public.employees where id = f5t.eid(41)), 'D3b. a province-only change keeps the pin (the province is not in the geocode query)');
select f5t.published_correction(42, 'pgtap 42 Typed Rd', 'Pgtap New City');
select is(f5t.dec(42, 'applied', 'pgtap 42 Edited Rd', 'New Brgy', 'pgtap renamed city', 'New Prov') ->> 'status', 'applied', 'D4. edited decide with an ALIAS city');
select ok((select r.new_street = 'pgtap 42 Typed Rd' and r.to_street = 'pgtap 42 Edited Rd' and r.to_city = 'Pgtap New City' from public.doc201_renewal_address_approval r where r.submission_id = f5t.sid(42)),
  'D4b. the typed new_* is never rewritten; to_* holds the saved edited value with the alias-resolved city label');
select f5t.published_correction(43);
select is(f5t.dec(43, 'applied', 'x', 'y', 'Not A Listed City', 'z') ->> 'status', 'city_not_listed', 'D5. an unlisted city answers city_not_listed');
select is((select count(*) from public.option_list_values where list_key = 'city' and label = 'Not A Listed City'), 0::bigint, 'D5b. ... and never reaches the shared option list');
update public.employees set street = 'HR moved it' where id = f5t.eid(43);
select is(public.doc201_renewal_decide_correction(f5t.sid(43), f5t.uid(1), f5t.cid(951), 'applied', 'a', 'b', 'Pgtap New City', 'c', 'pgtap 43 Old St', 'Old Brgy 43', 'Pgtap Old City', 'Old Prov') ->> 'status', 'changed',
  'D6b. a baseline the decider saw that is no longer on file answers changed, and the decision stays unstamped');
select is((select address_decision from public.doc201_renewal_address_approval where submission_id = f5t.sid(43)), null, 'D6c. ... undecided');
select f5t.published_correction(44);
select is(f5t.dec(44, 'kept_old', null, null, null, null) ->> 'status', 'kept_old', 'D7. keeping the old address records the decision');
select ok((select num_nonnulls(from_street, to_street, from_city, to_city) = 0 and address_decision_op is not null from public.doc201_renewal_address_approval where submission_id = f5t.sid(44)), 'D7b. ... with no decided pair');
select is(f5t.addr(44), 'pgtap 44 Old St|Old Brgy 44|Pgtap Old City|Old Prov', 'D7c. ... and the employee unchanged');
select f5t.sub(45); select f5t.claim(45, 45, f5t.m(45)); select f5t.apl(45, 45);
select is(f5t.dec(45, 'kept_old', null, null, null, null) ->> 'status', 'nothing_to_decide', 'D8. a matches has nothing to decide');
select is(f5t.dec(46, 'kept_old', null, null, null, null) ->> 'status', 'no_approval_row', 'D9. no check row at all answers no_approval_row');
select f5t.sub(47); select f5t.claim(47, 47, f5t.c(47));
select is(f5t.dec(47, 'kept_old', null, null, null, null) ->> 'status', 'not_decidable', 'D10. a pending / provisional claim is not_decidable (Decide never locks a row apply may still publish)');
select throws_ok($$ select public.doc201_renewal_decide_correction(f5t.sid(44), f5t.uid(1), null, 'kept_old', null, null, null, null, null, null, null, null) $$, '22023', 'doc201_address_missing_argument',
  'D11. a NULL op is a constant 22023 (a lost response could otherwise be attributed to any call)');

-- ---- W. recovery read, labels, waiting ------------------------------------------------------------------------------------------
select ok((select owned and approver_check = 'corrected' and address_decision = 'applied' and address_decided_by = f5t.uid(1) and address_decision_op = f5t.cid(901)
             from public.doc201_renewal_address_approval_recovery(f5t.sid(40))), 'W1. the recovery read returns owned, decision, decider and op of a decided owned correction');
select ok((select not owned and approver_check is null and address_decision is null and address_decided_by is null and address_decision_op is null
             from public.doc201_renewal_address_approval_recovery(f5t.sid(47))), 'W2. a provisional row reads as owned = false with every other column NULL (a lost-response read must not attribute a claim in flight)');
select ok((select not owned from public.doc201_renewal_address_approval_recovery(f5t.sid(46))), 'W2b. no row at all reads as owned = false, still one row');
select is((select count(*) from pg_proc p, unnest(p.proargnames) n where p.oid in ('public.doc201_renewal_address_approval_labels(uuid[])'::regprocedure,
    'public.doc201_renewal_address_approval_recovery(uuid)'::regprocedure) and n ~* 'street|barangay|city|province'), 0::bigint, 'W3. neither list read has an address column (labels only in any list payload)');
select ok(not exists (select 1 from public.doc201_renewal_address_approval_labels(array[f5t.sid(47), f5t.sid(46), f5t.sid(25), f5t.sid(26)])),
  'W4. labels returns nothing for provisional, absent and forged rows');
select ok((select approver_check = 'corrected' and address_decision = 'applied' and not via_bulk from public.doc201_renewal_address_approval_labels(array[f5t.sid(40)])), 'W4b. labels returns an owned decided row with its decision');
select ok(f5t.waits(10) and f5t.waits(13) and f5t.waits(30) is not true, 'W5. waiting lists published corrected undecided rows (10, 13) and not a matches (30)');
select ok(not f5t.waits(40) and not f5t.waits(44) and not f5t.waits(47) and not f5t.waits(24), 'W6. waiting excludes decided (40, 44), provisional (47) and rejected-then-reopened (24) rows');
select f5t.sub(48); update public.doc201_renewal_submissions set status = 'rejected' where id = f5t.sid(48);
select ok(not f5t.waits(48), 'W6b. ... and a rejected submission');
-- mixed sources and paging: F4a proposals + corrections, each listed once; total_count over both
select f5t.sub(51); select f5t.sub(52);
update public.doc201_renewal_submissions set status = 'approved', decided_by = f5t.uid(1), decided_at = now() + interval '1 hour' where id = f5t.sid(51);
update public.doc201_renewal_submissions set status = 'approved', decided_by = f5t.uid(1), decided_at = now() + interval '2 hours' where id = f5t.sid(52);
select f5t.ev(51); select f5t.ev(52);
insert into public.doc201_renewal_address (submission_id, address_check, proposed_street, proposed_city, address_on_file_hash)
values (f5t.sid(51), 'different', 'pgtap 51 Proposed', 'Pgtap New City', repeat('b', 64)), (f5t.sid(52), 'different', 'pgtap 52 Proposed', 'Pgtap New City', repeat('b', 64));
select ok(f5t.waits(51) and f5t.waits(52), 'W7b. both sources appear: F4a proposals (51, 52) and approver corrections (10, 13)');
select is((select count(*) from public.doc201_renewal_address_waiting() w where w.submission_id in (f5t.sid(10), f5t.sid(13), f5t.sid(51), f5t.sid(52))), 4::bigint, 'W8. each of the four fixture rows is listed exactly once (no row doubled by the union)');
select is((select count(distinct total_count) from public.doc201_renewal_address_waiting()), 1::bigint, 'W8b. total_count is one number over both sources');
select is((select count(*) from public.doc201_renewal_address_waiting(2, 1)), 2::bigint, 'W9. waiting(2, 1) pages across the union: two rows');
select is((select (select array_agg(submission_id) from public.doc201_renewal_address_waiting(2, 0)) && (select array_agg(submission_id) from public.doc201_renewal_address_waiting(2, 2))), false,
  'W9b. ... and consecutive pages never overlap (deterministic order decided_at DESC, id)');
select is((select w.submission_id from public.doc201_renewal_address_waiting(1, 0) w), f5t.sid(52), 'W9c. the newest decision (decided_at DESC) comes first across both sources');
select is((select count(*) from public.doc201_renewal_address_waiting_among(array[f5t.sid(10), f5t.sid(51), f5t.sid(47), f5t.sid(30)])), 2::bigint,
  'W10. waiting_among filters the same rule: the correction (10) and the proposal (51), not the provisional (47) or the matches (30)');
reset role;

-- ---- X. marker leftovers (20270227100200): the widened uq_drs_pending and the claim's expected_rev ---------------------------------
-- Failures caught: (1) a second submission admitted beside one that is mid-approval (approved + claim_id): the first's apply then wiped the second's
-- marker, or its revert after an unsuccessful copy collided with the second and stayed approved; (2) an approver paused on a loaded revision claiming a row that was
-- since rejected + reopened, or edited (rev moved), and then answering "already decided" or, worse, claiming it unfenced; a present-but-malformed
-- expected_rev falling through to an unfenced claim.
insert into public.employees (id, employee_type, status, first_name, last_name, street, barangay, city, province)
select f5t.eid(n), 'guard', 'on_duty', 'pgtap', 'f5-' || n, 'pgtap ' || n || ' Old St', 'Old Brgy ' || n, 'Pgtap Old City', 'Old Prov' from generate_series(61, 68) n;
create function f5t.dup(n int, dup int) returns void language sql as $$
  insert into public.doc201_renewal_submissions (id, employee_id, document_type_id, status, proposed_expiry, file_path, submitted_by)
  values (f5t.sid(dup), f5t.eid(n), f5t.ta(), 'pending', '2031-01-01', 'renewals/pgtap-f5-dup-' || dup, f5t.uid(1)) $$;
create function f5t.rv(n int) returns bigint language sql as $$ select rev from public.doc201_renewal_submissions where id = f5t.sid(n) $$;
create function f5t.live(n int) returns bigint language sql as $$
  select count(*) from public.doc201_renewal_submissions where employee_id = f5t.eid(n) and document_type_id = f5t.ta()
     and (status = 'pending' or (status = 'approved' and claim_id is not null)) $$;

-- X1 deny: A approved + claim_id set, then B pending for the same (employee, type)
select f5t.sub(61);
set local role service_role;
select is(f5t.claim(61, 61, f5t.m(61)) ->> 'status', 'ok', 'X1. fixture: A is claimed (approved, claim_id set)');
reset role;
select throws_ok($q$ select f5t.dup(61, 71) $q$, '23505', null, 'X1b. deny: a second PENDING submission for the pair while A holds a live claim is refused (uq_drs_pending)');
select is(f5t.st(61) || '/' || f5t.live(61), 'approved/' || f5t.cid(61) || '/' || f5t.uid(1) || '/1', 'X1c. ... A keeps its claim and is the only live row of the pair');
-- X2 allow: A's claim consumed by its apply (claim_id NULL, applied_claim_id set): the slot is free
select f5t.sub(62);
set local role service_role;
select f5t.claim(62, 62, f5t.m(62));
reset role;
update public.doc201_renewal_submissions set claim_id = null, applied_claim_id = f5t.cid(62) where id = f5t.sid(62);
select lives_ok($q$ select f5t.dup(62, 72) $q$, 'X2. allow: once A''s claim is consumed (applied), a new pending submission for the pair is admitted');
-- X3 allow: A claimed, the copy fails, A is reverted to pending: the revert keeps its slot and has no B to collide with
select f5t.sub(63);
set local role service_role;
select f5t.claim(63, 63, f5t.m(63));
select is(f5t.revert(63, 63), 'reverted', 'X3. allow: the revert after an unsuccessful copy of a claimed A succeeds');
reset role;
select is(f5t.st(63) || '/' || f5t.live(63), 'pending/-/-/1', 'X3b. ... A is pending again and still the only live row of the pair');

-- expected_rev: stale refuses (and changes nothing), current claims, absent = today's behaviour (C1 above), malformed fails closed
select f5t.sub(64);
set local role service_role;
select is(f5t.claim(64, 64, f5t.m(64) || jsonb_build_object('expected_rev', 99)) ->> 'status', 'rev_changed', 'X4. a STALE expected_rev on a pending submission answers rev_changed (not already_decided)');
select is(f5t.st(64) || '/' || f5t.rows(64) || '/' || f5t.audits(64), 'pending/-/-/0/0', 'X4b. ... nothing changed: still pending, no check row, no audit');
select is(f5t.claim(64, 64, f5t.m(64) || jsonb_build_object('expected_rev', f5t.rv(64))) ->> 'status', 'ok', 'X5. the CURRENT expected_rev claims');
reset role;
-- an edit (promise, detachment merge) bumps rev while the approver is looking at the old version
select f5t.sub(65);
update public.doc201_renewal_submissions set updated_at = now() where id = f5t.sid(65);
select is(f5t.rv(65), 2::bigint, 'X6. fixture: an edit moved rev 1 -> 2');
set local role service_role;
select is(f5t.claim(65, 65, f5t.m(65) || jsonb_build_object('expected_rev', 1)) ->> 'status', 'rev_changed', 'X6b. the approver who loaded rev 1 is refused with rev_changed after the edit');
select is(f5t.claim(65, 65, f5t.m(65) || jsonb_build_object('expected_rev', 2)) ->> 'status', 'ok', 'X6c. ... and the one who loaded rev 2 claims');
reset role;
-- a row that is no longer pending keeps the old answer
select f5t.sub(66);
update public.doc201_renewal_submissions set status = 'rejected', decided_by = f5t.uid(3), decided_at = now() where id = f5t.sid(66);
set local role service_role;
select is(f5t.claim(66, 66, f5t.m(66) || jsonb_build_object('expected_rev', 1)) ->> 'status', 'already_decided', 'X7. a decided row answers already_decided, not rev_changed');
reset role;
-- malformed expected_rev: fail closed
select f5t.sub(67);
set local role service_role;
select throws_ok(format($q$ select f5t.claim(67, 67, %L::jsonb) $q$, f5t.m(67) || jsonb_build_object('expected_rev', 1.5)), '22023', 'doc201_claim_bad_expected_rev', 'X8. deny: a fractional expected_rev fails closed (22023)');
select throws_ok(format($q$ select f5t.claim(67, 67, %L::jsonb) $q$, f5t.m(67) || jsonb_build_object('expected_rev', '1'::text)), '22023', 'doc201_claim_bad_expected_rev', 'X8b. deny: a string expected_rev fails closed');
select throws_ok(format($q$ select f5t.claim(67, 67, %L::jsonb) $q$, f5t.m(67) || jsonb_build_object('expected_rev', null::text)), '22023', 'doc201_claim_bad_expected_rev', 'X8c. deny: a JSON null expected_rev fails closed (never an unfenced claim)');
select throws_ok(format($q$ select f5t.claim(67, 67, %L::jsonb) $q$, f5t.m(67) || jsonb_build_object('expected_rev', 0)), '22023', 'doc201_claim_bad_expected_rev', 'X8d. deny: expected_rev 0 fails closed');
select is(f5t.st(67) || '/' || f5t.rows(67), 'pending/-/-/0', 'X8e. ... the submission stays pending with no check row after the refusals');
reset role;

select * from finish();
rollback;
