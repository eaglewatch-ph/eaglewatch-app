-- RED pgTAP for PR B "McDo DB lock order" (plan docs/superpowers/plans/2026-11-15-mcdo-lock-order.md, section 6.2, task 3).
-- Written BEFORE migration 20261210100000_mcdo_lock_order.sql: on the unmigrated schema the lock-order, statement-trigger, MV, gate,
-- sorted-bump, #2008 and #2050/#2065 cases FAIL; the receipt-order, claim, recover-counter and reconcile-`sending` cases pin today's
-- behaviour and pass before and after. Synthetic fixtures only; everything rolls back. Run by `supabase test db`.
--
-- Every reference to an object the migration creates goes through pg_temp.try() (dynamic SQL, errors caught), so a red run reports
-- each missing piece as its own failed assertion instead of aborting the file. no_plan(): the case count follows the file.
begin;
create extension if not exists pgtap with schema extensions;
select * from no_plan();

create function pg_temp.uid(n integer) returns uuid language sql immutable as $$ select ('b1000000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid $$;
create function pg_temp.try(p_sql text) returns text language plpgsql as $$
declare r text;
begin execute p_sql into r; return coalesce(r, '<null>'); exception when others then return 'ERR:' || sqlstate; end $$;
create function pg_temp.src(p text) returns text language sql as $$ select lower(prosrc) from pg_proc where pronamespace = 'public'::regnamespace and proname = p $$;
-- true when regex a occurs in s and regex b occurs after it
create function pg_temp.before(s text, a text, b text) returns boolean language sql as
  $$ select regexp_instr(s, a) > 0 and regexp_instr(s, b) > 0 and regexp_instr(s, a) < regexp_instr(s, b) $$;

-- ---- fixtures (the shape of uir_mcdo_sends_trigger.test.sql) -----------------------------------------------------------------------
insert into auth.users (id, email, aud, role) values
  ('a0000000-0000-4000-8000-0000000000a2', 'pgtap-lo-sa@pgtap.invalid', 'authenticated', 'authenticated'),
  ('a0000000-0000-4000-8000-0000000000a4', 'pgtap-lo-guard@pgtap.invalid', 'authenticated', 'authenticated'),
  ('a0000000-0000-4000-8000-0000000000a5', 'pgtap-lo-admin@pgtap.invalid', 'authenticated', 'authenticated');
update public.profiles set roles = array['sa'], status = 'active' where id = 'a0000000-0000-4000-8000-0000000000a2';
update public.profiles set roles = array['guard'], status = 'active' where id = 'a0000000-0000-4000-8000-0000000000a4';
update public.profiles set roles = array['admin'], status = 'active' where id = 'a0000000-0000-4000-8000-0000000000a5';
insert into public.clients (id, name) values ('c0000000-0000-4000-8000-0000000000c1', 'McDonalds');
insert into public.detachments (id, name, area, city, client_id, start_date) values
  ('d0000000-0000-4000-8000-0000000000d1', 'pgTAP LO D1', 'NCR', 'Pgtap City', 'c0000000-0000-4000-8000-0000000000c1', '2025-01-01'),
  ('d0000000-0000-4000-8000-0000000000d2', 'pgTAP LO D2', 'NCR', 'Pgtap City', 'c0000000-0000-4000-8000-0000000000c1', '2025-01-01');
insert into public.stores (id, name, area, client_id, detachment_id)
  values ('50000000-0000-4000-8000-0000000000e1', 'pgTAP LO S1', 'NCR', 'c0000000-0000-4000-8000-0000000000c1', 'd0000000-0000-4000-8000-0000000000d1');
insert into public.employees (id, employee_type, user_id) values
  ('e0000000-0000-4000-8000-0000000000e2', 'guard', 'a0000000-0000-4000-8000-0000000000a4');
update public.mcdo_form_settings set mcdo_client_id = 'c0000000-0000-4000-8000-0000000000c1', new_enabled_at = null, new_enabled = true, backlog_enabled = true,
  backlog_paused = false, send_paused_at = null, ai_paused_at = null, backoff_until = null;
delete from public.mcdo_type_mappings;
insert into public.mcdo_type_mappings (our_colour, our_type, mcdo_type, ongoing, active) values
  ('blue', 'LoA', 'A', true, true), ('blue', 'LoB', 'B', true, true), ('blue', 'LoPlain', 'P', false, true);

-- 40 UIRs: 1-3 LoA, 4 LoA, 5 LoB (statement-trigger block); 6-8, 9-10 (failure blocks); 11-13 (sorted bump, #2008); 20-29 (claim); 30-35 (receipt order)
insert into public.guard_uirs (id, guard_id, submitted_by, store_id, detachment_id, review_status, incident_date, incident_type, risk_category, what_text, created_at)
select pg_temp.uid(n), 'e0000000-0000-4000-8000-0000000000e2', 'a0000000-0000-4000-8000-0000000000a4', '50000000-0000-4000-8000-0000000000e1',
       'd0000000-0000-4000-8000-0000000000d1', 'approved', '2026-11-01 02:00+00',
       case when n = 5 or n = 12 then 'LoB' else 'LoA' end, 'blue', 'synthetic ' || n, '2026-11-02 03:00+00'
  from generate_series(1, 13) n;
insert into public.guard_uirs (id, guard_id, submitted_by, store_id, detachment_id, review_status, incident_date, incident_type, risk_category, what_text, created_at)
select pg_temp.uid(n), 'e0000000-0000-4000-8000-0000000000e2', 'a0000000-0000-4000-8000-0000000000a4', '50000000-0000-4000-8000-0000000000e1',
       'd0000000-0000-4000-8000-0000000000d1', 'approved', '2026-11-01 02:00+00', 'LoPlain', 'blue', 'synthetic ' || n, '2026-11-02 03:00+00'
  from generate_series(20, 35) n;
-- every send row to a plain queued row (the trigger made them `received`)
update public.uir_mcdo_sends set state = 'queued', lane = 'new', ready_at = now() - interval '1 minute', mapping_version = 1, store_hash = 'sh1', input_rev = 1;

-- ================================================================================================================================
-- A. Lock-order lints on the function bodies (catalog)
-- ================================================================================================================================
select is_empty($$select p.proname from pg_proc p where p.pronamespace = 'public'::regnamespace
    and (p.proname ~ '^mcdo_' or p.proname in ('ai_grammar_apply_system', 'invalidate_mcdo_sends')) and p.prosrc ~* 'guard_uirs[^;]{0,80}for update'$$,
  'R-a: no mcdo function and not ai_grammar_apply_system takes guard_uirs ... FOR UPDATE');
select ok(pg_temp.src('mcdo_apply_state_rules') !~ 'mcdo_form_settings for share', 'R-b: mcdo_apply_state_rules reads settings without a share lock');
select ok(pg_temp.src('mcdo_save_type_mapping') !~ 'update public\.mcdo_form_settings', 'R-d: mcdo_save_type_mapping never updates mcdo_form_settings');
select ok((length(pg_temp.src('mcdo_send_recover')) - length(replace(pg_temp.src('mcdo_send_recover'), 'update public.mcdo_form_settings', '')))
          = length('update public.mcdo_form_settings')
          and regexp_instr(pg_temp.src('mcdo_send_recover'), 'update public\.mcdo_form_settings') > regexp_instr(pg_temp.src('mcdo_send_recover'), 'end loop', 1, 2),
  'R-g(1): mcdo_send_recover has ONE settings UPDATE, after both loops');
select ok(pg_temp.before(pg_temp.src('mcdo_send_finish_attempt'), 'insert into public\.mcdo_receipts', 'update public\.mcdo_form_settings'), 'R-g: finish inserts the receipt before the settings UPDATE');
select ok(pg_temp.before(pg_temp.src('mcdo_send_recover'), 'insert into public\.mcdo_receipts', 'update public\.uir_mcdo_sends'), 'R-g: recover inserts the receipt before the S.response_id UPDATE');
select ok(pg_temp.before(pg_temp.src('mcdo_resolve_uncertain_sent'), 'insert into public\.mcdo_receipts', 'mcdo_patch_send\(p_uir'), 'R-g: manual resolution inserts the receipt BEFORE it patches S.response_id');
select ok(pg_temp.before(pg_temp.src('mcdo_import_apply_match'), 'insert into public\.mcdo_receipts', 'mcdo_patch_send\(p_uir')
          and pg_temp.before(pg_temp.src('mcdo_import_apply_match'), 'insert into public\.mcdo_receipts', 'update public\.mcdo_form_import_rows set linked'),
  'R-g: import inserts the receipt before the patch and before the import-row link');
select ok(pg_temp.src('mcdo_resolve_uncertain_sent') ~ 'insert into public\.mcdo_receipts[^;]{0,200}on conflict do nothing'
          and pg_temp.src('mcdo_import_apply_match') ~ 'insert into public\.mcdo_receipts[^;]{0,200}on conflict do nothing',
  'R-g(3): the receipt inserts of manual resolution and import are ON CONFLICT DO NOTHING (a lost race is a refusal)');
-- claim's locked re-select carries the #2231 trigger-error fence condition, so its S window is wider (450, as two bounded repeats: Postgres caps a repeat at 255) than the other functions' 255
select ok(pg_temp.src('mcdo_send_claim') ~ 'guard_uirs[^;]{0,80}for key share skip locked' and pg_temp.src('mcdo_send_claim') ~ 'uir_mcdo_sends[^;]{0,255}[^;]{0,195}for update skip locked'
          and pg_temp.src('mcdo_send_claim') !~ 'limit 1[^;]{0,40}for update',
  'claim: nonblocking G probe and S lock, both skip locked, batched (no single limit-1 FOR UPDATE scan)');
select ok(pg_temp.before(pg_temp.src('mcdo_transition'), 'guard_uirs[^;]{0,80}for key share', 'uir_mcdo_sends[^;]{0,255}for update'), 'R-e: transition takes G key-share before S');
select ok(pg_temp.before(pg_temp.src('mcdo_send_finish_attempt'), 'guard_uirs[^;]{0,80}for key share', 'uir_mcdo_sends[^;]{0,255}for update'), 'R-e: finish takes G key-share before S');
select ok(pg_temp.before(pg_temp.src('mcdo_apply_chain_decisions'), 'guard_uirs[^;]{0,80}for key share', 'uir_mcdo_sends[^;]{0,255}for update'), 'R-e: decisions takes G key-share before S');
select ok(pg_temp.before(pg_temp.src('mcdo_send_recover'), 'guard_uirs[^;]{0,80}for key share skip locked', 'uir_mcdo_sends[^;]{0,255}for update skip locked'), 'R-e: recover probes G (skip locked) before S');
select ok(pg_temp.before(pg_temp.src('mcdo_send_claim'), 'guard_uirs[^;]{0,80}for key share skip locked', 'uir_mcdo_sends[^;]{0,255}[^;]{0,195}for update skip locked'), 'R-e: claim probes G (skip locked) before S');
select ok(pg_temp.src('mcdo_apply_chain_decisions') ~ $re$order by \(e ->> 'uir_id'\)::uuid$re$, 'E1: decisions sorts by the uuid, not the text');
select ok(pg_temp.before(pg_temp.src('stores_resync_uir_client_id'), 'for no key update', 'update public\.guard_uirs')
          and pg_temp.before(pg_temp.src('detachments_resync_uir_client_id'), 'for no key update', 'update public\.guard_uirs'),
  'R-h(2): both resync functions pre-lock guard_uirs by id (FOR NO KEY UPDATE) before their UPDATE');
select is_empty($$select f.fn from (values ('mcdo_chain_dirty_queue'), ('mcdo_chain_dirty_flush'), ('mcdo_sync_guard_rows'), ('guard_uirs_mcdo_send_sync_ins'),
    ('guard_uirs_mcdo_send_sync_upd')) f(fn)
  where not exists (select 1 from pg_proc p where p.pronamespace = 'public'::regnamespace and p.proname = f.fn and p.prosecdef
    and exists (select 1 from unnest(p.proconfig) c where c like 'search_path=%')
    and not has_function_privilege('anon', p.oid, 'execute') and not has_function_privilege('authenticated', p.oid, 'execute'))$$,
  'the new helper and trigger functions exist, are born closed and (DEFINER ones) pin search_path');

-- ================================================================================================================================
-- B. Statement-level sync triggers (R-h(1))
-- ================================================================================================================================
select ok(exists (select 1 from pg_trigger t where t.tgrelid = 'public.guard_uirs'::regclass and t.tgname = 'trg_mcdo_send_sync_ins' and not t.tgisinternal
                    and (t.tgtype & 1) = 0 and (t.tgtype & 2) = 0 and (t.tgtype & 4) = 4 and t.tgnewtable is not null and t.tgenabled = 'O'),
  'trg_mcdo_send_sync_ins: AFTER INSERT, statement-level, NEW TABLE');
select ok(exists (select 1 from pg_trigger t where t.tgrelid = 'public.guard_uirs'::regclass and t.tgname = 'trg_mcdo_send_sync_upd' and not t.tgisinternal
                    and (t.tgtype & 1) = 0 and (t.tgtype & 2) = 0 and (t.tgtype & 16) = 16 and t.tgnewtable is not null and t.tgoldtable is not null
                    and t.tgattr::text = '' and t.tgenabled = 'O'),
  'trg_mcdo_send_sync_upd: AFTER UPDATE, statement-level, OLD and NEW TABLE, no column list');
select ok(pg_temp.src('guard_uirs_mcdo_send_sync') ~ '^\s*begin\s+return null;\s*end\s*$', 'the old row-trigger function is a no-op (the row trigger stays, inert)');

-- a 3-row UPDATE of one chain group re-classifies each row once and moves the group marker ONCE (one nextval)
create temp table seq0 as select last_value as v from public.mcdo_chain_generation_seq;
update public.guard_uirs set what_text = what_text || '!' where id in (pg_temp.uid(1), pg_temp.uid(2), pg_temp.uid(3));
select is((select count(*)::int from public.uir_mcdo_sends where uir_id in (pg_temp.uid(1), pg_temp.uid(2), pg_temp.uid(3)) and state = 'received' and input_rev = 2), 3,
  'a 3-row text UPDATE re-classifies all three rows exactly once (input_rev + 1)');
select is((select last_value from public.mcdo_chain_generation_seq) - (select v from seq0), 1::bigint, 'and bumps the chain marker of their group ONCE (queued, flushed at the end)');
-- rows of two groups: one marker each
delete from public.mcdo_chain_dirty;
update public.guard_uirs set what_text = what_text || '?' where id in (pg_temp.uid(4), pg_temp.uid(5));
select is((select count(*)::int from public.mcdo_chain_dirty where chain_group in ('d0000000-0000-4000-8000-0000000000d1|blue|LoA', 'd0000000-0000-4000-8000-0000000000d1|blue|LoB')), 2,
  'rows of two groups leave one marker each');
-- only unwatched columns changed: nothing written
select pg_temp.try($$select 1$$);
create temp table unw as select count(*) as errs, (select count(*) from public.mcdo_chain_dirty) as marks from public.mcdo_trigger_errors;
update public.guard_uirs set reviewer_notes = 'note' where id in (pg_temp.uid(6), pg_temp.uid(7));
select is((select input_rev from public.uir_mcdo_sends where uir_id = pg_temp.uid(6)), 1, 'a statement changing only unwatched columns re-classifies nothing');
-- one failing row does not stop the others
alter table public.uir_mcdo_sends add constraint pgtap_force_fail check (uir_id <> pg_temp.uid(7)) not valid;
update public.guard_uirs set what_text = what_text || '#' where id in (pg_temp.uid(6), pg_temp.uid(7), pg_temp.uid(8));
alter table public.uir_mcdo_sends drop constraint pgtap_force_fail;
select is((select count(*)::int from public.mcdo_trigger_errors where uir_id = pg_temp.uid(7)), 1, 'one failing row writes exactly one error row (that uir)');
select is((select count(*)::int from public.uir_mcdo_sends where uir_id in (pg_temp.uid(6), pg_temp.uid(8)) and state = 'received'), 2, 'and the other rows of the statement are still processed');
-- a forced flush failure writes one error row per id and does not raise
update public.uir_mcdo_sends set state = 'queued', input_rev = 1 where uir_id in (pg_temp.uid(9), pg_temp.uid(10));
alter table public.mcdo_chain_dirty add constraint pgtap_force_fail_flush check (false) not valid;
select lives_ok($$update public.guard_uirs set what_text = what_text || '%' where id in (pg_temp.uid(9), pg_temp.uid(10))$$, 'a flush failure never fails the statement');
alter table public.mcdo_chain_dirty drop constraint pgtap_force_fail_flush;
select is((select count(*)::int from public.mcdo_trigger_errors where uir_id in (pg_temp.uid(9), pg_temp.uid(10))), 2, 'a flush failure writes one error row per id of the statement');
select is((select count(*)::int from public.uir_mcdo_sends where uir_id in (pg_temp.uid(9), pg_temp.uid(10)) and state = 'queued' and input_rev = 1), 2,
  'and the rows are rolled back with the failed flush (unchanged, as the old row trigger did); the daily repair re-classifies them and re-marks both groups');
-- two-row INSERT creates two received rows
insert into public.guard_uirs (id, guard_id, submitted_by, store_id, detachment_id, review_status, incident_date, incident_type, risk_category, what_text, created_at)
select pg_temp.uid(n), 'e0000000-0000-4000-8000-0000000000e2', 'a0000000-0000-4000-8000-0000000000a4', '50000000-0000-4000-8000-0000000000e1',
       'd0000000-0000-4000-8000-0000000000d1', 'approved', '2026-11-01 02:00+00', 'LoPlain', 'blue', 'synthetic ' || n, '2026-11-02 03:00+00' from generate_series(40, 41) n;
select is((select count(*)::int from public.uir_mcdo_sends where uir_id in (pg_temp.uid(40), pg_temp.uid(41)) and state = 'received'), 2, 'a two-row INSERT creates two received rows');

-- ================================================================================================================================
-- C. #2050 / #2065 filed_at through the statement trigger
-- ================================================================================================================================
update public.uir_mcdo_sends set state = 'sent', input_rev = 1, edited_after_send = false where uir_id = pg_temp.uid(11);
update public.uir_mcdo_sends set state = 'queued', input_rev = 1 where uir_id = pg_temp.uid(12);
update public.guard_uirs set filed_at = coalesce(filed_at, created_at) - interval '1 day' where id in (pg_temp.uid(11), pg_temp.uid(12));
select is((select edited_after_send from public.uir_mcdo_sends where uir_id = pg_temp.uid(11)), true, '#2050/#2065: a filed_at correction on a SENT row flags edited_after_send');
select is((select state || '/' || input_rev from public.uir_mcdo_sends where uir_id = pg_temp.uid(12)), 'received/2', 'and on a queued row re-classifies it (input_rev + 1)');
select is((select s.filed_at = g.created_at from public.uir_mcdo_sends s join public.guard_uirs g on g.id = s.uir_id where s.uir_id = pg_temp.uid(12)), true, 'uir_mcdo_sends.filed_at stays the RECEIPT time (guard_uirs.created_at)');
select ok(col_description('public.uir_mcdo_sends'::regclass, (select attnum from pg_attribute where attrelid = 'public.uir_mcdo_sends'::regclass and attname = 'filed_at')) ilike '%RECEIPT time%',
  'the uir_mcdo_sends.filed_at column comment explains the receipt time');
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"a0000000-0000-4000-8000-0000000000a2","role":"authenticated"}', true);
update public.guard_uirs set filed_at = filed_at - interval '5 days' where id = pg_temp.uid(13);
reset role;
select is((select input_rev from public.uir_mcdo_sends where uir_id = pg_temp.uid(13)), 1, 'an authenticated caller cannot move filed_at and nothing is flagged or re-classified');

-- ================================================================================================================================
-- D. Sorted chain-dirty bumps (C5, functional twin of T6)
-- ================================================================================================================================
update public.uir_mcdo_sends set state = 'queued', input_rev = 1 where uir_id in (pg_temp.uid(2), pg_temp.uid(12));
delete from public.mcdo_chain_dirty;
-- uid(12) is in the HIGH group (LoB); moving it into the LOW group LoA must bump the LOW group first
update public.guard_uirs set incident_type = 'LoA' where id = pg_temp.uid(12);
select ok((select g_lo.generation < g_hi.generation from public.mcdo_chain_dirty g_lo, public.mcdo_chain_dirty g_hi
            where g_lo.chain_group = 'd0000000-0000-4000-8000-0000000000d1|blue|LoA' and g_hi.chain_group = 'd0000000-0000-4000-8000-0000000000d1|blue|LoB'),
  'C5: a move high -> low bumps the lower group first (generation(low) < generation(high))');
delete from public.mcdo_chain_dirty;
update public.guard_uirs set incident_type = 'LoB' where id = pg_temp.uid(12);
select ok((select g_lo.generation < g_hi.generation from public.mcdo_chain_dirty g_lo, public.mcdo_chain_dirty g_hi
            where g_lo.chain_group = 'd0000000-0000-4000-8000-0000000000d1|blue|LoA' and g_hi.chain_group = 'd0000000-0000-4000-8000-0000000000d1|blue|LoB'),
  'C5: a move low -> high bumps the lower group first too');
delete from public.mcdo_chain_dirty;
select public.invalidate_mcdo_sends(array[pg_temp.uid(2), pg_temp.uid(5)], null, null, 'sweep');
select is((select count(*)::int from public.mcdo_chain_dirty where chain_group like 'd0000000-0000-4000-8000-0000000000d1|blue|Lo%'), 2, 'invalidate over rows of two groups leaves both markers');

-- ================================================================================================================================
-- E. mapping_version lives in mcdo_mapping_state (MV); the old settings column, its freeze trigger and function are dropped (#2248)
-- ================================================================================================================================
select is(pg_temp.try($$select count(*)::text from public.mcdo_mapping_state$$), '1', 'MV: mcdo_mapping_state holds exactly one row');
select is(pg_temp.try($$select (c.relrowsecurity and not has_table_privilege('authenticated', c.oid, 'insert') and not has_table_privilege('authenticated', c.oid, 'update')
    and not has_table_privilege('authenticated', c.oid, 'delete') and not has_table_privilege('service_role', c.oid, 'insert') and not has_table_privilege('service_role', c.oid, 'update')
    and has_table_privilege('authenticated', c.oid, 'select') and has_table_privilege('service_role', c.oid, 'select'))::text
    from pg_class c where c.oid = 'public.mcdo_mapping_state'::regclass$$), 'true', 'MV: RLS on, select only for authenticated and service_role, no session role writes');
select hasnt_column('public', 'mcdo_form_settings', 'mapping_version', '#2248: the frozen settings.mapping_version column is dropped');
select is(pg_temp.try($$select count(*)::text from pg_trigger t where t.tgname = 'mcdo_settings_mapping_version_frozen' and not t.tgisinternal$$), '0', '#2248: its freeze trigger is gone');
select is(pg_temp.try($$select count(*)::text from pg_proc p where p.proname = 'mcdo_settings_mapping_version_frozen'$$), '0', '#2248: and its trigger function');
select lives_ok($$update public.mcdo_form_settings set backlog_paused = backlog_paused$$, 'an update of a settings column still succeeds');
create temp table mv0 as select mapping_version as v from public.mcdo_mapping_state;
select lives_ok($$select public.mcdo_save_type_mapping(null, 'blue', 'LoNew', 'New', false, true, 'a0000000-0000-4000-8000-0000000000a5')$$, 'the saver succeeds');
select is(pg_temp.try($$select mapping_version::text from public.mcdo_mapping_state$$), ((select v from mv0) + 1)::text, 'and bumps MV by exactly one');

-- ================================================================================================================================
-- F. #2008 repair of trigger failures; reconcile of `sending` rows
-- ================================================================================================================================
delete from public.mcdo_trigger_errors;   -- the statement-trigger cases above leave error rows of their own: start the repair block clean
update public.uir_mcdo_sends set state = 'queued', input_rev = 1, override_mcdo_type = 'stale', override_by = 'a0000000-0000-4000-8000-0000000000a2' where uir_id = pg_temp.uid(20);
update public.uir_mcdo_sends set state = 'sent', input_rev = 1, edited_after_send = false where uir_id = pg_temp.uid(21);
alter table public.uir_mcdo_sends add constraint pgtap_force_fail check (false) not valid;
update public.guard_uirs set what_text = what_text || '+', incident_type = 'LoPlain' where id in (pg_temp.uid(20), pg_temp.uid(21));
alter table public.uir_mcdo_sends drop constraint pgtap_force_fail;
insert into public.mcdo_trigger_errors (uir_id, sqlstate) values (null, 'XX000');
select is((select state || '/' || input_rev from public.uir_mcdo_sends where uir_id = pg_temp.uid(20)), 'queued/1', '#2008: a failed trigger leaves the row unchanged');
select is((select count(*)::int from public.mcdo_trigger_errors where uir_id in (pg_temp.uid(20), pg_temp.uid(21))), 2, 'and writes one unrepaired error row per UIR');
create temp table rec1 as select public.mcdo_reconcile() as j;
select is(pg_temp.try($$select (j ->> 'trigger_repaired') from rec1$$), '2', '#2008: reconcile reports trigger_repaired = 2');
select is((select state || '/' || input_rev || '/' || coalesce(override_mcdo_type, 'none') from public.uir_mcdo_sends where uir_id = pg_temp.uid(20)), 'received/2/none',
  '#2008: the queued row is re-classified (received, input_rev + 1, stale override dropped)');
select is((select edited_after_send from public.uir_mcdo_sends where uir_id = pg_temp.uid(21)), true, '#2008: the sent row is flagged edited_after_send');
select is(pg_temp.try($$select count(*)::text from public.mcdo_trigger_errors where uir_id in (pg_temp.uid(20), pg_temp.uid(21)) and repaired_at is not null$$), '2', '#2008: the error rows are stamped repaired_at');
select is(pg_temp.try($$select count(*)::text from public.mcdo_trigger_errors where uir_id is null and repaired_at is null$$), '1', '#2008: a null-uir_id error row is ignored');
create temp table rec2 as select public.mcdo_reconcile() as j;
select is((select input_rev from public.uir_mcdo_sends where uir_id = pg_temp.uid(20)), 2, '#2008: a second reconcile changes nothing');
-- a `sending` row that turns ineligible: flagged, counted in neither counter (as today), processed once
update public.uir_mcdo_sends set state = 'sending', claim_id = gen_random_uuid(), claimed_at = now(), ineligible_after_send = false where uir_id = pg_temp.uid(22);
-- (locked = an unresolved mcdo attempt: without one a sending row is not locked and the rules would move it to not_eligible)
insert into public.uir_mcdo_attempts (id, uir_id, target, payload, payload_hash, definition_hash, phase, started_at)
values ('b3000000-0000-4000-8000-000000000004', pg_temp.uid(22), 'mcdo', '{}', 'h', 'd', 'dispatching', now());
alter table public.guard_uirs disable trigger trg_mcdo_send_sync;
alter table public.guard_uirs disable trigger trg_mcdo_send_sync_ins;
alter table public.guard_uirs disable trigger trg_mcdo_send_sync_upd;
update public.guard_uirs set review_status = 'pending' where id = pg_temp.uid(22);
alter table public.guard_uirs enable trigger trg_mcdo_send_sync;
alter table public.guard_uirs enable trigger trg_mcdo_send_sync_ins;
alter table public.guard_uirs enable trigger trg_mcdo_send_sync_upd;
create temp table rec3 as select public.mcdo_reconcile() as j;
select is((select ineligible_after_send from public.uir_mcdo_sends where uir_id = pg_temp.uid(22)), true, 'reconcile: a sending row that turned ineligible gets its flag');
select is((select (j ->> 'to_not_eligible') || '/' || (j ->> 'flagged_locked') from rec3), '0/0', 'reconcile: such a row is counted in neither to_not_eligible nor flagged_locked');

-- ================================================================================================================================
-- G. Receipt-order functional tests (refusals unchanged; a lost race is a refusal, not a 23505)
-- ================================================================================================================================
update public.uir_mcdo_sends set state = 'uncertain', claim_id = null, lane = 'new', input_rev = 1 where uir_id in (pg_temp.uid(30), pg_temp.uid(31), pg_temp.uid(32), pg_temp.uid(33));
insert into public.mcdo_receipts (response_id, uir_id, source) values ('111111111', pg_temp.uid(34), 'sent');
update public.uir_mcdo_sends set state = 'sent', response_id = '222222222' where uir_id = pg_temp.uid(35);
select is(public.mcdo_resolve_uncertain_sent(pg_temp.uid(30), null, '111111111', 'a0000000-0000-4000-8000-0000000000a5', 'admin'), 'response_in_use', 'manual resolution to an id with a committed receipt of another UIR is refused');
select is(public.mcdo_resolve_uncertain_sent(pg_temp.uid(30), null, '222222222', 'a0000000-0000-4000-8000-0000000000a5', 'admin'), 'response_in_use', 'and to an id held by another send row');
select is((select state from public.uir_mcdo_sends where uir_id = pg_temp.uid(30)), 'uncertain', 'a refusal changes nothing');
select is(public.mcdo_resolve_uncertain_sent(pg_temp.uid(31), null, '333333333', 'a0000000-0000-4000-8000-0000000000a5', 'admin'), 'ok', 'the normal path returns ok');
select is((select count(*)::int from public.mcdo_receipts where uir_id = pg_temp.uid(31) and response_id = '333333333' and source = 'manual')
          || '/' || (select state from public.uir_mcdo_sends where uir_id = pg_temp.uid(31)) || '/' || (select count(*)::int from public.uir_mcdo_send_events where uir_id = pg_temp.uid(31) and to_state = 'sent'),
  '1/sent/1', 'with the receipt, the sent state and the event');
insert into public.mcdo_form_imports (id, filename) values ('b2000000-0000-4000-8000-000000000001', 'pgtap.xlsx');
insert into public.mcdo_form_import_rows (import_id, response_id, store_number, agency) values
  ('b2000000-0000-4000-8000-000000000001', '444444444', '1', 'EWI'), ('b2000000-0000-4000-8000-000000000001', '111111111', '1', 'EWI');
select is(public.mcdo_import_apply_match(pg_temp.uid(32), 'uncertain', 1, '111111111', 'b2000000-0000-4000-8000-000000000001', 'a0000000-0000-4000-8000-0000000000a5', 'import'), 'response_in_use',
  'import: an id with a committed receipt is refused');
select is((select linked_uir_id is null from public.mcdo_form_import_rows where response_id = '111111111'), true, 'import: and the import row is not linked');
select is(public.mcdo_import_apply_match(pg_temp.uid(32), 'uncertain', 1, '444444444', 'b2000000-0000-4000-8000-000000000001', 'a0000000-0000-4000-8000-0000000000a5', 'import'), 'ok', 'import (uncertain branch): ok');
select is((select (linked_uir_id = pg_temp.uid(32))::text || '/' || link_kind from public.mcdo_form_import_rows where response_id = '444444444'), 'true/import_resolved', 'import: the row is linked only on ok');

-- ================================================================================================================================
-- H. Claim: more than 25 leading non-matching rows do not hide the oldest due row; lane isolation
-- ================================================================================================================================
update public.uir_mcdo_sends set state = 'received' where uir_id not in (select pg_temp.uid(n) from generate_series(20, 29) n);
-- 10 claimable rows; make 26 leading rows in the 'new' lane not due by adding a batch of future-dated rows ahead of them
insert into public.guard_uirs (id, guard_id, submitted_by, store_id, detachment_id, review_status, incident_date, incident_type, risk_category, what_text, created_at)
select pg_temp.uid(100 + n), 'e0000000-0000-4000-8000-0000000000e2', 'a0000000-0000-4000-8000-0000000000a4', '50000000-0000-4000-8000-0000000000e1',
       'd0000000-0000-4000-8000-0000000000d1', 'approved', '2026-11-01 02:00+00', 'LoPlain', 'blue', 'future ' || n, '2026-11-02 03:00+00' from generate_series(1, 26) n;
update public.uir_mcdo_sends set state = 'queued', lane = 'new', ready_at = now() + interval '1 hour', next_attempt_at = null, incident_day = date '2025-01-01' + (right(uir_id::text, 4))::int % 100
 where uir_id in (select pg_temp.uid(100 + n) from generate_series(1, 26) n);
update public.uir_mcdo_sends set lane = 'new', state = 'queued', ready_at = now() - interval '1 minute', incident_day = date '2026-01-01' + (right(uir_id::text, 2))::int where uir_id in (select pg_temp.uid(n) from generate_series(20, 29) n);
update public.mcdo_form_settings set lease_owner = 'a0000000-0000-4000-8000-0000000000a5', lease_expires_at = now() + interval '1 hour';
select is((select uir_id from public.mcdo_send_claim('new', 'a0000000-0000-4000-8000-0000000000a5', gen_random_uuid())), pg_temp.uid(20), 'claim returns the oldest DUE row behind 26 not-due rows');
select is((select count(*)::int from public.mcdo_send_claim('backlog', 'a0000000-0000-4000-8000-0000000000a5', gen_random_uuid())), 0, 'claim is lane-isolated');
select is((select count(*)::int from public.mcdo_send_claim('new', 'a0000000-0000-4000-8000-0000000000ff', gen_random_uuid())), 0, 'claim with a foreign lease owner returns nothing');

-- ================================================================================================================================
-- I. recover: the counters are zeroed once, after the loops, and not when every stashed attempt conflicts
-- ================================================================================================================================
update public.uir_mcdo_sends set state = 'sending', claim_id = gen_random_uuid(), claimed_at = now() - interval '10 minutes' where uir_id in (pg_temp.uid(24), pg_temp.uid(25));
insert into public.uir_mcdo_attempts (id, uir_id, target, payload, payload_hash, definition_hash, phase, response_id, http_status, started_at) values
  ('b3000000-0000-4000-8000-000000000001', pg_temp.uid(24), 'mcdo', '{}', 'h', 'd', 'dispatching', '555555555', 200, now() - interval '10 minutes'),
  ('b3000000-0000-4000-8000-000000000002', pg_temp.uid(25), 'mcdo', '{}', 'h', 'd', 'dispatching', '111111111', 200, now() - interval '9 minutes');
update public.mcdo_form_settings set consecutive_failures = 3, consecutive_uncertain = 1, consecutive_presend = 2;
select public.mcdo_send_recover(60);
select is((select consecutive_failures || '/' || consecutive_uncertain || '/' || consecutive_presend from public.mcdo_form_settings), '0/0/0', 'recover: a stashed-response resolution zeroes the three counters');
select is((select state || '/' || last_error_code from public.uir_mcdo_sends where uir_id = pg_temp.uid(25)), 'uncertain/response_id_conflict', 'recover: a conflicting stashed id parks the row as uncertain');
update public.mcdo_form_settings set consecutive_failures = 3, consecutive_uncertain = 1, consecutive_presend = 2;
update public.uir_mcdo_sends set state = 'sending', claim_id = gen_random_uuid(), claimed_at = now() - interval '10 minutes' where uir_id = pg_temp.uid(26);
insert into public.uir_mcdo_attempts (id, uir_id, target, payload, payload_hash, definition_hash, phase, response_id, http_status, started_at)
values ('b3000000-0000-4000-8000-000000000003', pg_temp.uid(26), 'mcdo', '{}', 'h', 'd', 'dispatching', '111111111', 200, now() - interval '10 minutes');
select public.mcdo_send_recover(60);
select is((select consecutive_failures || '/' || consecutive_uncertain || '/' || consecutive_presend from public.mcdo_form_settings), '3/1/2', 'recover: when every stashed attempt conflicts the counters are NOT zeroed');

-- ================================================================================================================================
-- J. #2008 repair cap: at most 200 error rows per run, oldest first; the rest wait for the next run
-- ================================================================================================================================
delete from public.mcdo_trigger_errors;
insert into public.guard_uirs (id, guard_id, submitted_by, store_id, detachment_id, review_status, incident_date, incident_type, risk_category, what_text, created_at)
select pg_temp.uid(1000 + n), 'e0000000-0000-4000-8000-0000000000e2', 'a0000000-0000-4000-8000-0000000000a4', '50000000-0000-4000-8000-0000000000e1',
       'd0000000-0000-4000-8000-0000000000d1', 'approved', '2026-11-01 02:00+00', 'LoPlain', 'blue', 'cap ' || n, '2026-11-02 03:00+00' from generate_series(1, 250) n;
insert into public.mcdo_trigger_errors (uir_id, sqlstate) select pg_temp.uid(1000 + n), 'XX000' from generate_series(1, 250) n;
create temp table cap1 as select public.mcdo_reconcile() as j;
select is((select (j ->> 'trigger_repaired')::int from cap1), 200, '#2008 cap: the first run repairs exactly 200 error rows');
select is((select count(*)::int from public.mcdo_trigger_errors where repaired_at is null), 50, '#2008 cap: 50 stay unrepaired');
select is((select min(id) from public.mcdo_trigger_errors where repaired_at is null), (select min(id) + 200 from public.mcdo_trigger_errors), '#2008 cap: the unrepaired ones are the newest (oldest taken first)');
create temp table cap2 as select public.mcdo_reconcile() as j;
select is((select (j ->> 'trigger_repaired')::int from cap2), 50, '#2008 cap: the next run takes the remaining 50');
select is((select count(*)::int from public.mcdo_trigger_errors where repaired_at is null), 0, '#2008 cap: nothing is left unrepaired');

-- ================================================================================================================================
-- K. R1-B1: a failed marker flush must not lose the OLD chain's marker (soft-delete of an unsent anchor)
-- ================================================================================================================================
-- uid(50) is the unsent anchor of chain X (detachment d2), uid(51) is skipped as its repeat. Soft-deleting 50 while the flush fails must leave
-- no committed half: the repair has to end with X's marker written, so B can be released.
insert into public.guard_uirs (id, guard_id, submitted_by, store_id, detachment_id, review_status, incident_date, incident_type, risk_category, what_text, created_at)
select pg_temp.uid(n), 'e0000000-0000-4000-8000-0000000000e2', 'a0000000-0000-4000-8000-0000000000a4', '50000000-0000-4000-8000-0000000000e1',
       'd0000000-0000-4000-8000-0000000000d2', 'approved', '2026-11-01 02:00+00', 'LoA', 'blue', 'synthetic ' || n, '2026-11-02 03:00+00' from generate_series(50, 51) n;
update public.uir_mcdo_sends set state = 'queued', input_rev = 1, chain_group = 'd0000000-0000-4000-8000-0000000000d2|blue|LoA' where uir_id = pg_temp.uid(50);
update public.uir_mcdo_sends set state = 'skipped_repeat', input_rev = 1, chain_group = 'd0000000-0000-4000-8000-0000000000d2|blue|LoA', repeat_of_uir_id = pg_temp.uid(50)
 where uir_id = pg_temp.uid(51);
delete from public.mcdo_chain_dirty where chain_group = 'd0000000-0000-4000-8000-0000000000d2|blue|LoA';
delete from public.mcdo_trigger_errors;
alter table public.mcdo_chain_dirty add constraint pgtap_force_fail_flush_k check (false) not valid;
select lives_ok($$update public.guard_uirs set deleted_at = now() where id = pg_temp.uid(50)$$, 'R1-B1: a soft-delete whose marker flush fails does not fail the statement');
alter table public.mcdo_chain_dirty drop constraint pgtap_force_fail_flush_k;
select is((select count(*)::int from public.mcdo_trigger_errors where uir_id = pg_temp.uid(50) and repaired_at is null), 1, 'R1-B1: the failed flush records an unrepaired error row for the anchor');
create temp table recK as select public.mcdo_reconcile() as j;
select is((select state from public.uir_mcdo_sends where uir_id = pg_temp.uid(50)), 'not_eligible', 'R1-B1: after the repair the soft-deleted anchor is not_eligible');
select is((select count(*)::int from public.mcdo_chain_dirty where chain_group = 'd0000000-0000-4000-8000-0000000000d2|blue|LoA'), 1,
  'R1-B1: after the repair the OLD chain has its marker, so its skipped_repeat row can be released');

-- ================================================================================================================================
-- L. #2393 repair order: up to 200 distinct UIRs per run; never-failed first, then queued, then oldest; a failed repair rotates to the back
-- ================================================================================================================================
-- (the deny side, anon/authenticated cannot execute mcdo_reconcile, is already asserted for every mcdo_* function in section A and in rls_uir_mcdo_sends.test.sql)
delete from public.mcdo_trigger_errors;
-- L1: 200 older error rows of UIRs that are not queued, then ONE newer row of a queued UIR (1250). On the old function the queued UIR sits outside the oldest-200 window.
update public.uir_mcdo_sends set state = 'queued', input_rev = 1 where uir_id = pg_temp.uid(1250);
insert into public.mcdo_trigger_errors (uir_id, sqlstate) select pg_temp.uid(1000 + n), 'XX000' from generate_series(1, 200) n;
insert into public.mcdo_trigger_errors (uir_id, sqlstate) values (pg_temp.uid(1250), 'XX000');
create temp table l1 as select public.mcdo_reconcile() as j;
select is((select count(*)::int from public.mcdo_trigger_errors where uir_id = pg_temp.uid(1250) and repaired_at is not null), 1,
  '#2393: a queued UIR whose error row is newer than 200 other unrepaired rows is repaired in the first run');
select is((select (j ->> 'trigger_repaired')::int from l1), 200, '#2393: and the run still repairs exactly 200 UIRs');
select is((select count(*)::int from public.mcdo_trigger_errors where repaired_at is null), 1, '#2393: so one non-queued UIR waits for the next run');

-- L2: a UIR with several error rows counts ONCE toward the cap (old: the oldest 200 rows, interleaved 2 per UIR = 100 UIRs per run; `order by n, k` fixes the id order).
delete from public.mcdo_trigger_errors;
insert into public.mcdo_trigger_errors (uir_id, sqlstate) select pg_temp.uid(1000 + n), 'XX000' from generate_series(1, 200) n, generate_series(1, 2) k order by n, k;
insert into public.mcdo_trigger_errors (uir_id, sqlstate) values (pg_temp.uid(1201), 'XX000');
create temp table l2 as select public.mcdo_reconcile() as j;
select is((select (j ->> 'trigger_repaired')::int from l2), 200, '#2393: 200 UIRs with two error rows each are all repaired in one run (a UIR counts once toward the cap)');
select is((select count(*)::int from public.mcdo_trigger_errors where repaired_at is null), 1, '#2393: only the 201st UIR waits');

-- L3: a repair that fails stamps repair_failed_at, and the next run takes the never-failed UIRs before it.
-- UIR 2001 (queued, oldest error row) fails every repair: a NOT VALID check refuses any write to its send row. 399 others never fail.
delete from public.mcdo_trigger_errors;
insert into public.guard_uirs (id, guard_id, submitted_by, store_id, detachment_id, review_status, incident_date, incident_type, risk_category, what_text, created_at)
select pg_temp.uid(2000 + n), 'e0000000-0000-4000-8000-0000000000e2', 'a0000000-0000-4000-8000-0000000000a4', '50000000-0000-4000-8000-0000000000e1',
       'd0000000-0000-4000-8000-0000000000d1', 'approved', '2026-11-01 02:00+00', 'LoPlain', 'blue', 'rot ' || n, '2026-11-02 03:00+00' from generate_series(1, 400) n;
update public.uir_mcdo_sends set state = 'queued', input_rev = 1 where uir_id = pg_temp.uid(2001);
insert into public.mcdo_trigger_errors (uir_id, sqlstate) select pg_temp.uid(2000 + n), 'XX000' from generate_series(1, 400) n;
alter table public.uir_mcdo_sends add constraint pgtap_force_fail_l3 check (uir_id <> 'b1000000-0000-4000-8000-000000002001') not valid;
create temp table l3a as select public.mcdo_reconcile() as j;
select is((select (j ->> 'trigger_repaired') || '/' || (j ->> 'trigger_repair_failed') from l3a), '199/1', '#2393: run 1 repairs 199 and counts the failing UIR as failed');
select is(pg_temp.try($$select count(*)::text from public.mcdo_trigger_errors where uir_id = 'b1000000-0000-4000-8000-000000002001' and repaired_at is null and repair_failed_at is not null$$), '1',
  '#2393: the failed repair stamps repair_failed_at and the row stays unrepaired');
-- R1-B1: the failing UIR is soft-deleted before run 2, so its queued send row also qualifies for the ordinary `to_not_eligible` pass. That pass runs the same
-- (still refused) write; outside the repair's handler it would abort the whole run, every run. The statement trigger's own marker write fails and adds a second error row.
update public.guard_uirs set deleted_at = now() where id = pg_temp.uid(2001);
create temp table l3b (j jsonb);
select lives_ok($$insert into l3b select public.mcdo_reconcile()$$, '#2393 R1-B1: a failed UIR that also qualifies for an ordinary pass does not abort the run');
select is((select (j ->> 'trigger_repaired') || '/' || (j ->> 'trigger_repair_failed') || '/' || (j ->> 'to_not_eligible') from l3b), '200/0/0',
  '#2393: run 2 takes the 200 never-failed UIRs first; the failed one takes no slot at the head and its ordinary pass waits for its repair turn');
select is((select count(distinct uir_id)::int from public.mcdo_trigger_errors where repaired_at is null), 1, '#2393: only the failing UIR is left');
alter table public.uir_mcdo_sends drop constraint pgtap_force_fail_l3;
create temp table l3c as select public.mcdo_reconcile() as j;
select is((select (j ->> 'trigger_repaired') || '/' || (j ->> 'trigger_repair_failed') from l3c), '1/0', '#2393: once the cause is gone the failed UIR is repaired (repaired_at as today)');
select is((select state from public.uir_mcdo_sends where uir_id = pg_temp.uid(2001)), 'not_eligible', '#2393 R1-B1: and the deferred ordinary effect (soft-deleted -> not_eligible) lands with the repair');
select is((select count(*)::int from public.mcdo_trigger_errors where repaired_at is null), 0, '#2393: nothing is left unrepaired');

-- L4 (R1-S1): rotation among FAILED UIRs: 201 failed UIRs with distinct stamps; the MOST recently failed one has the lowest error id. The run takes the 200 that
-- failed longest ago, so the recent one is the one left (ordering `desc nulls first` would take it first and leave the oldest failure).
delete from public.mcdo_trigger_errors;
insert into public.mcdo_trigger_errors (uir_id, sqlstate, repair_failed_at)
select pg_temp.uid(2001 + n), 'XX000', now() - n * interval '1 day' from generate_series(1, 201) n order by n;
create temp table l4 as select public.mcdo_reconcile() as j;
select is((select (j ->> 'trigger_repaired')::int from l4), 200, '#2393: a run over 201 previously failed UIRs repairs 200');
select is((select string_agg(uir_id::text, ',') from public.mcdo_trigger_errors where repaired_at is null), pg_temp.uid(2002)::text,
  '#2393: the one left is the UIR that failed most recently (failures rotate, longest-ago first)');

-- ================================================================================================================================
-- M. #2396 the two admin notices name the McDo UIR Stats page, not the old "McDo sending page"
-- ================================================================================================================================
select is((select description from public.notification_registry where source = 'admin' and key = 'mcdo_form.send_failing'),
  'McDo''s form keeps refusing or failing our sends. Sending is paused or backing off; check the McDo UIR Stats page.', '#2396: send_failing names McDo UIR Stats');
select is((select description from public.notification_registry where source = 'admin' and key = 'mcdo_form.canary_ready'),
  'The first backlog day has been sent. Check McDo''s form and press continue on the McDo UIR Stats page.', '#2396: canary_ready names McDo UIR Stats');
select is((select count(*)::int from public.notification_registry where description ilike '%McDo sending page%'), 0, '#2396: no registry description names the old page');

-- ================================================================================================================================
-- N. #2490 a chain whose marker write fails persistently must not roll back the whole run or starve the others
-- ================================================================================================================================
-- Unlike section K the refusal stays in place ACROSS reconcile calls: a NOT VALID check refuses any marker write for chain X only.
-- Failure caught: the unguarded final flush raises, the run rolls back every healthy repair, nothing records the failed attempt, and the queued UIR on X
-- (repair_failed_at still null) wins the head slot again on the next run, forever. (The deny side, anon/authenticated cannot execute mcdo_reconcile, is section A.)
delete from public.mcdo_trigger_errors;
delete from public.mcdo_chain_dirty;
-- 400 healthy UIRs on chain d1|LoA (3001-3400) and the UIR on chain X = d2|LoA (3500, queued, so the #2393 order puts it at the head of the first run)
insert into public.guard_uirs (id, guard_id, submitted_by, store_id, detachment_id, review_status, incident_date, incident_type, risk_category, what_text, created_at)
select pg_temp.uid(3000 + n), 'e0000000-0000-4000-8000-0000000000e2', 'a0000000-0000-4000-8000-0000000000a4', '50000000-0000-4000-8000-0000000000e1',
       'd0000000-0000-4000-8000-0000000000d1', 'approved', '2026-11-01 02:00+00', 'LoA', 'blue', 'flush ' || n, '2026-11-02 03:00+00' from generate_series(1, 400) n;
insert into public.guard_uirs (id, guard_id, submitted_by, store_id, detachment_id, review_status, incident_date, incident_type, risk_category, what_text, created_at)
values (pg_temp.uid(3500), 'e0000000-0000-4000-8000-0000000000e2', 'a0000000-0000-4000-8000-0000000000a4', '50000000-0000-4000-8000-0000000000e1',
        'd0000000-0000-4000-8000-0000000000d2', 'approved', '2026-11-01 02:00+00', 'LoA', 'blue', 'flush X', '2026-11-02 03:00+00');
update public.uir_mcdo_sends set state = 'queued', input_rev = 1, ready_at = now() - interval '1 minute' where uir_id = pg_temp.uid(3500);
delete from public.mcdo_trigger_errors;
insert into public.mcdo_trigger_errors (uir_id, sqlstate) select pg_temp.uid(3000 + n), 'XX000' from generate_series(1, 400) n order by n;
insert into public.mcdo_trigger_errors (uir_id, sqlstate) values (pg_temp.uid(3500), 'XX000');   -- the NEWEST error row
delete from public.mcdo_chain_dirty;
alter table public.mcdo_chain_dirty add constraint pgtap_force_fail_n check (chain_group <> 'd0000000-0000-4000-8000-0000000000d2|blue|LoA') not valid;

create temp table n1 (j jsonb);
select lives_ok($$insert into n1 select public.mcdo_reconcile()$$, '#2490: a persistent marker failure on one chain does not abort the run');
select is((select (j ->> 'trigger_repaired') || '/' || (j ->> 'trigger_repair_failed') from n1), '199/1',
  '#2490: the healthy repairs of the fixed 200-UIR cohort commit (199; the freed slot is NOT refilled) and the chain-X UIR counts as failed');
select is((select count(*)::int from public.mcdo_trigger_errors where uir_id = pg_temp.uid(3500) and repaired_at is null and repair_failed_at is not null), 1,
  '#2490: the chain-X UIR stays unrepaired with repair_failed_at set (a failed attempt is recorded)');
select is((select state || '/' || input_rev from public.uir_mcdo_sends where uir_id = pg_temp.uid(3500)), 'queued/1',
  '#2490: atomicity: the chain-X send row is unchanged (no send change committed without its marker)');
select is((select count(*)::int from public.mcdo_chain_dirty where chain_group = 'd0000000-0000-4000-8000-0000000000d2|blue|LoA'), 0, '#2490: and chain X has no marker');
select is((select count(*)::int from public.mcdo_chain_dirty where chain_group = 'd0000000-0000-4000-8000-0000000000d1|blue|LoA'), 1,
  '#2490: the healthy chain d1 got its marker in the same run');

create temp table n2 (j jsonb);
select lives_ok($$insert into n2 select public.mcdo_reconcile()$$, '#2490: the next run lives too');
select is((select (j ->> 'trigger_repaired') || '/' || (j ->> 'trigger_repair_failed') from n2), '200/0',
  '#2490: it takes the 200 never-failed UIRs first: the chain-X UIR does not win the head slot again');
select is((select count(distinct uir_id)::int from public.mcdo_trigger_errors where repaired_at is null), 2, '#2490: only the chain-X UIR and the one healthy UIR the first run left over are unrepaired');

-- N2: an ordinary-pass UIR (no error rows: `missing`, triggers off so it has no send row) on chain X, next to an ordinary UIR on a healthy chain
alter table public.guard_uirs disable trigger trg_mcdo_send_sync;
alter table public.guard_uirs disable trigger trg_mcdo_send_sync_ins;
alter table public.guard_uirs disable trigger trg_mcdo_send_sync_upd;
insert into public.guard_uirs (id, guard_id, submitted_by, store_id, detachment_id, review_status, incident_date, incident_type, risk_category, what_text, created_at)
select pg_temp.uid(n), 'e0000000-0000-4000-8000-0000000000e2', 'a0000000-0000-4000-8000-0000000000a4', '50000000-0000-4000-8000-0000000000e1',
       d, 'approved', '2026-11-01 02:00+00', 'LoA', 'blue', 'flush ordinary ' || n, '2026-11-02 03:00+00'
  from (values (3600, 'd0000000-0000-4000-8000-0000000000d2'::uuid), (3601, 'd0000000-0000-4000-8000-0000000000d1'::uuid)) v(n, d);
alter table public.guard_uirs enable trigger trg_mcdo_send_sync;
alter table public.guard_uirs enable trigger trg_mcdo_send_sync_ins;
alter table public.guard_uirs enable trigger trg_mcdo_send_sync_upd;
delete from public.mcdo_chain_dirty;
create temp table n3 (j jsonb);
select lives_ok($$insert into n3 select public.mcdo_reconcile()$$, '#2490: an ordinary-pass UIR on the failing chain does not abort the run either');
select is((select count(*)::int from public.mcdo_trigger_errors where uir_id = pg_temp.uid(3600) and repaired_at is null and repair_failed_at is not null), 1,
  '#2490: it gets one unrepaired error row with repair_failed_at set (the sender will not claim it meanwhile)');
select is((select count(*)::int from public.uir_mcdo_sends where uir_id = pg_temp.uid(3600)), 0, '#2490: and its send row was not created (rolled back with its marker)');
select is((select count(*)::int from public.uir_mcdo_sends where uir_id = pg_temp.uid(3601)), 1, '#2490: the ordinary UIR on the healthy chain is processed in the same run');
select is((select count(*)::int from public.mcdo_chain_dirty where chain_group = 'd0000000-0000-4000-8000-0000000000d1|blue|LoA'), 1, '#2490: and its marker is written');

-- N3: the cause is gone: the next run repairs chain X's UIRs and writes its marker
alter table public.mcdo_chain_dirty drop constraint pgtap_force_fail_n;
create temp table n4 (j jsonb);
select lives_ok($$insert into n4 select public.mcdo_reconcile()$$, '#2490: once the cause is gone the run lives');
select is((select (j ->> 'trigger_repair_failed') from n4), '0', '#2490: nothing is counted as failed');
select is((select count(*)::int from public.mcdo_trigger_errors where uir_id in (pg_temp.uid(3500), pg_temp.uid(3600)) and repaired_at is null), 0,
  '#2490: the chain-X UIRs are repaired');
select is((select count(*)::int from public.uir_mcdo_sends where uir_id = pg_temp.uid(3600)), 1, '#2490: the deferred send row is created');
select is((select count(*)::int from public.mcdo_chain_dirty where chain_group = 'd0000000-0000-4000-8000-0000000000d2|blue|LoA'), 1, '#2490: and chain X now has its marker');

-- N4: a TRANSIENT flush error (every probe succeeds) still aborts the run as before and records nothing: recording failed attempts for UIRs whose chain is
-- healthy would push them behind the rest for no reason. The first marker write of the run fails (a sequence is not undone by a rollback), later ones pass.
create sequence public.pgtap_flaky_seq;
create function public.pgtap_flaky() returns trigger language plpgsql as $f$
begin
  if nextval('public.pgtap_flaky_seq') = 1 then raise exception 'pgtap flaky marker write' using errcode = 'P0001'; end if;
  return new;
end $f$;
create trigger pgtap_flaky before insert or update on public.mcdo_chain_dirty for each row execute function public.pgtap_flaky();
alter table public.guard_uirs disable trigger trg_mcdo_send_sync;
alter table public.guard_uirs disable trigger trg_mcdo_send_sync_ins;
alter table public.guard_uirs disable trigger trg_mcdo_send_sync_upd;
insert into public.guard_uirs (id, guard_id, submitted_by, store_id, detachment_id, review_status, incident_date, incident_type, risk_category, what_text, created_at)
values (pg_temp.uid(3700), 'e0000000-0000-4000-8000-0000000000e2', 'a0000000-0000-4000-8000-0000000000a4', '50000000-0000-4000-8000-0000000000e1',
        'd0000000-0000-4000-8000-0000000000d1', 'approved', '2026-11-01 02:00+00', 'LoA', 'blue', 'flush transient', '2026-11-02 03:00+00');
alter table public.guard_uirs enable trigger trg_mcdo_send_sync;
alter table public.guard_uirs enable trigger trg_mcdo_send_sync_ins;
alter table public.guard_uirs enable trigger trg_mcdo_send_sync_upd;
select throws_ok($$select public.mcdo_reconcile()$$, 'P0001', 'pgtap flaky marker write', '#2490: a transient flush error aborts the run with the original error');
select is((select count(*)::int from public.mcdo_trigger_errors where uir_id = pg_temp.uid(3700)), 0, '#2490: and records no failed attempt for the UIR');
select is((select count(*)::int from public.uir_mcdo_sends where uir_id = pg_temp.uid(3700)), 0, '#2490: and commits none of the run''s send changes');

-- N5 (R1-B1, R2-B2): the repair cohort is fixed for the run. 201 never-failed repair candidates, two of them (X1 queued, X2 last) on the failing chain X. Pass 1 takes X1 and 199
-- healthy ones; the retry must NOT admit the 201st candidate X2 into the freed slot (that would replay and roll back every healthy repair once per extra broken UIR, and a
-- backlog of broken UIRs would need one full pass each). X2 is left for the next run, untouched.
delete from public.mcdo_trigger_errors;
delete from public.mcdo_chain_dirty;
insert into public.guard_uirs (id, guard_id, submitted_by, store_id, detachment_id, review_status, incident_date, incident_type, risk_category, what_text, created_at)
select pg_temp.uid(n), 'e0000000-0000-4000-8000-0000000000e2', 'a0000000-0000-4000-8000-0000000000a4', '50000000-0000-4000-8000-0000000000e1',
       case when n in (3900, 3901) then 'd0000000-0000-4000-8000-0000000000d2'::uuid else 'd0000000-0000-4000-8000-0000000000d1'::uuid end,
       'approved', '2026-11-01 02:00+00', 'LoA', 'blue', 'flush refill ' || n, '2026-11-02 03:00+00'
  from (select 4000 + k as n from generate_series(1, 199) k union all select 3900 union all select 3901) t;
update public.uir_mcdo_sends set state = 'queued', input_rev = 1, ready_at = now() - interval '1 minute' where uir_id = pg_temp.uid(3900);
delete from public.mcdo_trigger_errors;
insert into public.mcdo_trigger_errors (uir_id, sqlstate) select pg_temp.uid(4000 + n), 'XX000' from generate_series(1, 199) n order by n;
insert into public.mcdo_trigger_errors (uir_id, sqlstate) values (pg_temp.uid(3900), 'XX000'), (pg_temp.uid(3901), 'XX000');
delete from public.mcdo_chain_dirty;
alter table public.mcdo_chain_dirty add constraint pgtap_force_fail_n5 check (chain_group <> 'd0000000-0000-4000-8000-0000000000d2|blue|LoA') not valid;
create temp table n5 (j jsonb);
select lives_ok($$insert into n5 select public.mcdo_reconcile()$$, '#2490 R2-B2: the retry does not abort');
select is((select (j ->> 'trigger_repaired') || '/' || (j ->> 'trigger_repair_failed') from n5), '199/1', '#2490 R2-B2: the 199 healthy repairs commit, only the cohort''s chain-X UIR counts as failed');
select is((select string_agg(uir_id::text || '=' || (repair_failed_at is not null)::text, ',' order by uir_id) from public.mcdo_trigger_errors where uir_id in (pg_temp.uid(3900), pg_temp.uid(3901)) and repaired_at is null),
  pg_temp.uid(3900)::text || '=true,' || pg_temp.uid(3901)::text || '=false',
  '#2490 R2-B2: X1 is stamped failed, the 201st candidate X2 is left for the next run (not refilled, not stamped)');
select is((select count(*)::int from public.mcdo_chain_dirty where chain_group = 'd0000000-0000-4000-8000-0000000000d2|blue|LoA'), 0, '#2490 R2-B2: chain X has no marker');
alter table public.mcdo_chain_dirty drop constraint pgtap_force_fail_n5;

-- N6 (R1-B3): two chains fail with DIFFERENT codes (X: check violation 23514, Y: 22012). The first flush error is chain Y's (groups are written sorted), but the new error row
-- of the chain-X UIR must carry X's own code, not Y's.
delete from public.mcdo_trigger_errors;
delete from public.mcdo_chain_dirty;
alter table public.guard_uirs disable trigger trg_mcdo_send_sync;
alter table public.guard_uirs disable trigger trg_mcdo_send_sync_ins;
alter table public.guard_uirs disable trigger trg_mcdo_send_sync_upd;
insert into public.guard_uirs (id, guard_id, submitted_by, store_id, detachment_id, review_status, incident_date, incident_type, risk_category, what_text, created_at)
values (pg_temp.uid(4300), 'e0000000-0000-4000-8000-0000000000e2', 'a0000000-0000-4000-8000-0000000000a4', '50000000-0000-4000-8000-0000000000e1',
        'd0000000-0000-4000-8000-0000000000d2', 'approved', '2026-11-01 02:00+00', 'LoA', 'blue', 'flush two codes X', '2026-11-02 03:00+00'),
       (pg_temp.uid(4301), 'e0000000-0000-4000-8000-0000000000e2', 'a0000000-0000-4000-8000-0000000000a4', '50000000-0000-4000-8000-0000000000e1',
        'd0000000-0000-4000-8000-0000000000d1', 'approved', '2026-11-01 02:00+00', 'LoB', 'blue', 'flush two codes Y', '2026-11-02 03:00+00');
alter table public.guard_uirs enable trigger trg_mcdo_send_sync;
alter table public.guard_uirs enable trigger trg_mcdo_send_sync_ins;
alter table public.guard_uirs enable trigger trg_mcdo_send_sync_upd;
create function public.pgtap_y_fail() returns trigger language plpgsql as $f$
begin
  if new.chain_group = 'd0000000-0000-4000-8000-0000000000d1|blue|LoB' then raise exception 'pgtap chain Y' using errcode = '22012'; end if;
  return new;
end $f$;
create trigger pgtap_y_fail before insert or update on public.mcdo_chain_dirty for each row execute function public.pgtap_y_fail();
alter table public.mcdo_chain_dirty add constraint pgtap_force_fail_n6 check (chain_group <> 'd0000000-0000-4000-8000-0000000000d2|blue|LoA') not valid;
create temp table n6 (j jsonb);
select lives_ok($$insert into n6 select public.mcdo_reconcile()$$, '#2490 R1-B3: two failing chains with different codes do not abort the run');
select is((select string_agg(uir_id::text || '=' || sqlstate, ',' order by uir_id) from public.mcdo_trigger_errors where uir_id in (pg_temp.uid(4300), pg_temp.uid(4301)) and repaired_at is null),
  pg_temp.uid(4300)::text || '=23514,' || pg_temp.uid(4301)::text || '=22012',
  '#2490 R1-B3: each excluded UIR records the code of ITS failing chain, not the first flush error''s');
alter table public.mcdo_chain_dirty drop constraint pgtap_force_fail_n6;
drop trigger pgtap_y_fail on public.mcdo_chain_dirty;

-- N7 (R2-B3): an un-approved UIR whose send row is on chain Q (it queues ONLY Q when it moves to not_eligible) but whose fields now map to chain P. P and Q both fail with
-- different codes and P sorts first; another UIR queues P. The to_not_eligible UIR must record Q's code (its own queue), not P's.
delete from public.mcdo_trigger_errors;
delete from public.guard_uirs where id in (pg_temp.uid(4300), pg_temp.uid(4301));
delete from public.mcdo_chain_dirty;
insert into public.guard_uirs (id, guard_id, submitted_by, store_id, detachment_id, review_status, incident_date, incident_type, risk_category, what_text, created_at)
values (pg_temp.uid(4400), 'e0000000-0000-4000-8000-0000000000e2', 'a0000000-0000-4000-8000-0000000000a4', '50000000-0000-4000-8000-0000000000e1',
        'd0000000-0000-4000-8000-0000000000d2', 'approved', '2026-11-01 02:00+00', 'LoA', 'blue', 'flush drift Q', '2026-11-02 03:00+00');
alter table public.guard_uirs disable trigger trg_mcdo_send_sync;
alter table public.guard_uirs disable trigger trg_mcdo_send_sync_ins;
alter table public.guard_uirs disable trigger trg_mcdo_send_sync_upd;
update public.guard_uirs set review_status = 'pending', detachment_id = 'd0000000-0000-4000-8000-0000000000d1' where id = pg_temp.uid(4400);
insert into public.guard_uirs (id, guard_id, submitted_by, store_id, detachment_id, review_status, incident_date, incident_type, risk_category, what_text, created_at)
values (pg_temp.uid(4401), 'e0000000-0000-4000-8000-0000000000e2', 'a0000000-0000-4000-8000-0000000000a4', '50000000-0000-4000-8000-0000000000e1',
        'd0000000-0000-4000-8000-0000000000d1', 'approved', '2026-11-01 02:00+00', 'LoA', 'blue', 'flush drift P', '2026-11-02 03:00+00');
alter table public.guard_uirs enable trigger trg_mcdo_send_sync;
alter table public.guard_uirs enable trigger trg_mcdo_send_sync_ins;
alter table public.guard_uirs enable trigger trg_mcdo_send_sync_upd;
create function public.pgtap_p_fail() returns trigger language plpgsql as $f$
begin
  if new.chain_group = 'd0000000-0000-4000-8000-0000000000d1|blue|LoA' then raise exception 'pgtap chain P' using errcode = '22012'; end if;
  return new;
end $f$;
create trigger pgtap_p_fail before insert or update on public.mcdo_chain_dirty for each row execute function public.pgtap_p_fail();
alter table public.mcdo_chain_dirty add constraint pgtap_force_fail_n7 check (chain_group <> 'd0000000-0000-4000-8000-0000000000d2|blue|LoA') not valid;
create temp table n7 (j jsonb);
select is((select g.detachment_id::text || '/' || g.review_status || '/' || s.chain_group from public.guard_uirs g join public.uir_mcdo_sends s on s.uir_id = g.id where g.id = pg_temp.uid(4400)),
  'd0000000-0000-4000-8000-0000000000d1/pending/d0000000-0000-4000-8000-0000000000d2|blue|LoA', '#2490 R2-B3 setup: the UIR is un-approved, its data maps to P and its send row is still on Q');
select lives_ok($$insert into n7 select public.mcdo_reconcile()$$, '#2490 R2-B3: two failing chains, one UIR with a drifted send chain, do not abort the run');
select is((select string_agg(uir_id::text || '=' || sqlstate, ',' order by uir_id) from public.mcdo_trigger_errors where uir_id in (pg_temp.uid(4400), pg_temp.uid(4401)) and repaired_at is null),
  pg_temp.uid(4400)::text || '=23514,' || pg_temp.uid(4401)::text || '=22012',
  '#2490 R2-B3: the code comes from the chains the UIR itself queued (Q: 23514), not from another failing chain its fields map to (P: 22012)');
alter table public.mcdo_chain_dirty drop constraint pgtap_force_fail_n7;
drop trigger pgtap_p_fail on public.mcdo_chain_dirty;

select * from finish();
rollback;
