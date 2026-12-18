-- Super Admin "Merge into another store": pgTAP for supabase/migrations/20270225100300_merge_detachment_as.sql.
-- Each assertion names the production failure it catches. Synthetic data only (fixed UUIDs, .invalid addresses); everything rolls back.
begin;
create extension if not exists pgtap with schema extensions;
select * from no_plan();

create function pg_temp.u(n int) returns uuid language sql immutable as $$ select ('29250000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid $$;
create function pg_temp.sqlstate_of(p_sql text) returns text language plpgsql as $$ begin execute p_sql; return 'no error'; exception when others then return sqlstate; end $$;
create function pg_temp.msg_of(p_sql text) returns text language plpgsql as $$ begin execute p_sql; return 'no error'; exception when others then return sqlerrm; end $$;

-- u1 admin, u2 guard, u3 inactive admin
insert into auth.users (id, email, aud, role) select pg_temp.u(n), 'pgtap-mga-' || n || '@pgtap.invalid', 'authenticated', 'authenticated' from generate_series(1, 3) n;
alter table public.profiles drop constraint if exists profiles_elevated_implies_admin;
update public.profiles set roles = array['admin'], status = 'active' where id = pg_temp.u(1);
update public.profiles set roles = array['guard'], status = 'active' where id = pg_temp.u(2);
update public.profiles set roles = array['admin'], status = 'inactive' where id = pg_temp.u(3);
set local session_replication_role = replica;
insert into public.clients (id, name) values (pg_temp.u(901), 'pgTAP client');
insert into public.detachments (id, name, area, city, client_id)
select pg_temp.u(n), 'pgTAP as-merge site ' || n, 'NCR', 'Pgtap City', pg_temp.u(901) from generate_series(10, 25) n;
set local session_replication_role = origin;

-- catches (deny): any signed-in user (or the public) calling the wrapper straight from the browser and naming any actor
select ok(not has_function_privilege('authenticated', 'public.merge_detachment_as(uuid,uuid,uuid,text)', 'EXECUTE'), 'deny: authenticated cannot execute merge_detachment_as');
select ok(not has_function_privilege('anon', 'public.merge_detachment_as(uuid,uuid,uuid,text)', 'EXECUTE'), 'deny: anon cannot execute merge_detachment_as');
-- catches (allow): the server action's service-role call losing its grant
select ok(has_function_privilege('service_role', 'public.merge_detachment_as(uuid,uuid,uuid,text)', 'EXECUTE'), 'allow: service_role can execute merge_detachment_as');
set local role authenticated;
select is(pg_temp.sqlstate_of(format('select public.merge_detachment_as(%L, %L, %L, %L)', pg_temp.u(10), pg_temp.u(11), pg_temp.u(1), 'pgTAP as-merge site 10')), '42501', 'deny: a signed-in session is refused with permission denied');
reset role;

-- catches (deny): a non-admin, inactive or unknown actor id getting a merge through the wrapper
select is(pg_temp.msg_of(format('select public.merge_detachment_as(%L, %L, %L, %L)', pg_temp.u(10), pg_temp.u(11), pg_temp.u(2), 'pgTAP as-merge site 10')), 'Only an admin can merge stores.', 'deny: a guard actor is refused');
select is(pg_temp.msg_of(format('select public.merge_detachment_as(%L, %L, %L, %L)', pg_temp.u(10), pg_temp.u(11), pg_temp.u(3), 'pgTAP as-merge site 10')), 'Only an admin can merge stores.', 'deny: an inactive admin actor is refused');
select is(pg_temp.msg_of(format('select public.merge_detachment_as(%L, %L, %L, %L)', pg_temp.u(10), pg_temp.u(11), pg_temp.u(999), 'pgTAP as-merge site 10')), 'Only an admin can merge stores.', 'deny: an unknown actor is refused');
select is((select count(*)::int from public.detachments where id = pg_temp.u(10)), 1, 'a refused call merged nothing');

-- catches (allow + attribution): a merge recorded with merged_by NULL (the plain service-role call), or the wrapper not merging at all
set local role service_role;
select set_config('request.jwt.claims', json_build_object('role', 'service_role')::text, true);
select lives_ok(format('select public.merge_detachment_as(%L, %L, %L, %L)', pg_temp.u(10), pg_temp.u(11), pg_temp.u(1), 'pgTAP as-merge site 10'), 'allow: service_role merges as an admin actor');
reset role;
select is((select merged_by from public.detachment_merges where src_id = pg_temp.u(10) and dst_id = pg_temp.u(11)), pg_temp.u(1), 'the merge record names the admin who pressed the button');
select is((select count(*)::int from public.detachments where id = pg_temp.u(10)), 0, 'the old site is gone');
select is(current_setting('request.jwt.claims', true)::jsonb ->> 'role', 'service_role', 'the existing role claim survives the wrapper');

-- catches: the merge function's own plain-English refusals being swallowed or reworded by the wrapper (the app shows P0001 text as is)
set local role service_role;
select is(pg_temp.sqlstate_of(format('select public.merge_detachment_as(%L, %L, %L, %L)', pg_temp.u(12), pg_temp.u(12), pg_temp.u(1), 'pgTAP as-merge site 12')), 'P0001', 'a refusal from merge_detachment keeps its P0001 code through the wrapper');
reset role;

-- catches (the race): a rename that commits between the app's name check and the RPC letting the merge delete a store whose current name was never
-- confirmed. The name merge_detachment recorded under its own lock must equal the typed one, or the whole merge rolls back.
set local role service_role;
select is(pg_temp.msg_of(format('select public.merge_detachment_as(%L, %L, %L, %L)', pg_temp.u(13), pg_temp.u(14), pg_temp.u(1), 'A different name')),
  'The store was renamed while you were merging — nothing was changed. Check the name and try again.', 'a mismatched expected name is refused with the renamed message');
select is(pg_temp.sqlstate_of(format('select public.merge_detachment_as(%L, %L, %L, %L)', pg_temp.u(13), pg_temp.u(14), pg_temp.u(1), 'A different name')), 'P0001', 'the mismatch refusal is P0001');
select is(pg_temp.sqlstate_of(format('select public.merge_detachment_as(%L, %L, %L, %L)', pg_temp.u(13), pg_temp.u(14), pg_temp.u(1), '   ')), 'P0001', 'a blank expected name is refused up front');
select is(pg_temp.sqlstate_of(format('select public.merge_detachment_as(%L, %L, %L, %L)', pg_temp.u(13), pg_temp.u(14), pg_temp.u(1), null::text)), 'P0001', 'a null expected name is refused up front');
reset role;
select is((select count(*)::int from public.detachments where id = pg_temp.u(13)), 1, 'a refused (mismatched) call leaves the old store in place');
select is((select count(*)::int from public.detachment_merges where src_id = pg_temp.u(13)), 0, 'a refused (mismatched) call leaves no merge record');
-- catches (allow): a stored name with repeated or non-breaking spaces (the page shows them as plain single spaces) being refused with a false
-- "renamed" message: the app sends the exact name it read, and the comparison is exact
set local session_replication_role = replica;
update public.detachments set name = 'pgTAP  as-merge' || chr(160) || 'site 13 ' where id = pg_temp.u(13);
set local session_replication_role = origin;
set local role service_role;
select is(pg_temp.sqlstate_of(format('select public.merge_detachment_as(%L, %L, %L, %L)', pg_temp.u(13), pg_temp.u(14), pg_temp.u(1), 'pgTAP as-merge site 13')), 'P0001', 'deny: a name that is not exactly the stored name is refused');
select lives_ok(format('select public.merge_detachment_as(%L, %L, %L, %L)', pg_temp.u(13), pg_temp.u(14), pg_temp.u(1), 'pgTAP  as-merge' || chr(160) || 'site 13 '), 'allow: the exact stored name (repeated, non-breaking and trailing spaces) merges');
reset role;
select is((select count(*)::int from public.detachments where id = pg_temp.u(13)), 0, 'the old store is gone after the exact-name merge');

-- catches: the wrapper losing its function-level statement_timeout (PostgREST hoists it into the transaction; without it a merge over 8s dies with 57014)
select ok((select p.proconfig @> array['statement_timeout=45s'] and p.prosecdef from pg_proc p where p.oid = 'public.merge_detachment_as(uuid,uuid,uuid,text)'::regprocedure), 'merge_detachment_as carries statement_timeout=45s and stays SECURITY DEFINER');

-- fixtures for the after-check: a guard u(201) at the kept site u(16); a document type for the late filing
set local session_replication_role = replica;
insert into public.employees (id, employee_type, full_name, guard_code, detachment_id) values (pg_temp.u(201), 'guard', 'pgTAP as-merge guard', 'PGT-MGA-201', pg_temp.u(16));
set local session_replication_role = origin;

-- catches (deny): a record that names the old store through a column with no foreign key (here a document filing written while the merge ran,
-- simulated by an AFTER DELETE trigger on the store) surviving the merge and pointing at a deleted store. The wrapper must refuse and roll back.
create function pg_temp.late_filing() returns trigger language plpgsql as $$
begin
  insert into public.employee_document_records (id, employee_id, document_type_id, filing_site_id) select pg_temp.u(701), pg_temp.u(201), t.id, old.id from public.document_types t limit 1;
  return old;
end $$;
alter table public.employee_document_records disable trigger zz_edr_filing_site_exists;  -- the new guard would refuse the late filing first; this proves the after-check backstop
create trigger pgtap_late_filing after delete on public.detachments for each row when (old.id = '29250000-0000-4000-8000-000000000015') execute function pg_temp.late_filing();
set local role service_role;
select is(pg_temp.msg_of(format('select public.merge_detachment_as(%L, %L, %L, %L)', pg_temp.u(15), pg_temp.u(16), pg_temp.u(1), 'pgTAP as-merge site 15')),
  'New records arrived at this store during the merge — nothing was changed. Run it again.', 'deny: a late filing naming the deleted store refuses the merge');
select is(pg_temp.sqlstate_of(format('select public.merge_detachment_as(%L, %L, %L, %L)', pg_temp.u(15), pg_temp.u(16), pg_temp.u(1), 'pgTAP as-merge site 15')), 'P0001', 'the late-arrival refusal is P0001');
reset role;
select is((select count(*)::int from public.detachments where id = pg_temp.u(15)), 1, 'the refused merge left the old store in place');
select is((select count(*)::int from public.employee_document_records where filing_site_id = pg_temp.u(15)), 0, 'the refused merge left no filing pointing at the old store');
select is((select count(*)::int from public.detachment_merges where src_id = pg_temp.u(15)), 0, 'the refused merge left no merge record');
drop trigger pgtap_late_filing on public.detachments;
alter table public.employee_document_records enable trigger zz_edr_filing_site_exists;

-- catches (allow): the after-check refusing every merge of a guard moved between the two stores (the R1-B1 carve-out: a ledger row and a status change
-- whose two stores are src and dst, status not 'borrowed', are left as written on purpose and still name the old id)
set local session_replication_role = replica;
insert into public.licence_applied_ops (employee_id, request_id, prior_status, prior_detachment_id, applied_status, applied_detachment_id, applied_txid, superseded_at)
  values (pg_temp.u(201), pg_temp.u(0), 'on_duty', pg_temp.u(17), 'swap_day_off', pg_temp.u(18), 9, now());
insert into public.licence_status_changes (employee_id, change_id, prior_status, prior_detachment_id, new_status, new_detachment_id, writer, source_kind, changed_txid, changed_on)
  values (pg_temp.u(201), 777901, 'on_duty', pg_temp.u(17), 'swap_day_off', pg_temp.u(18), 'system', 'unnoted', 1, current_date);
set local session_replication_role = origin;
set local role service_role;
select lives_ok(format('select public.merge_detachment_as(%L, %L, %L, %L)', pg_temp.u(17), pg_temp.u(18), pg_temp.u(1), 'pgTAP as-merge site 17'), 'allow: a merge whose only survivors are the src-to-dst ledger carve-out rows goes through');
reset role;
select is((select count(*)::int from public.detachments where id = pg_temp.u(17)), 0, 'the old store is gone after the carve-out merge');
select is((select prior_detachment_id::text || '/' || applied_detachment_id::text from public.licence_applied_ops where employee_id = pg_temp.u(201)), pg_temp.u(17)::text || '/' || pg_temp.u(18)::text, 'the carve-out ledger row was left as written');

-- catches (deny, NULL counterpart): a ledger row or status change naming the old store with NO other store (a late 'resigned' write) escaping the
-- after-check because `not (NULL and ...)` is NULL and EXISTS skips it. The late rows are written by AFTER DELETE triggers, one per table.
set local session_replication_role = replica;
insert into public.employees (id, employee_type, full_name, guard_code, detachment_id) values (pg_temp.u(202), 'guard', 'pgTAP as-merge guard 2', 'PGT-MGA-202', pg_temp.u(16));
set local session_replication_role = origin;
create function pg_temp.late_status_change() returns trigger language plpgsql as $$
begin
  insert into public.licence_status_changes (employee_id, change_id, prior_status, prior_detachment_id, new_status, new_detachment_id, writer, source_kind, changed_txid, changed_on)
    values (pg_temp.u(202), 777902, 'on_duty', old.id, 'resigned', null, 'system', 'unnoted', 1, current_date);
  return old;
end $$;
create function pg_temp.late_ledger_row() returns trigger language plpgsql as $$
begin
  insert into public.licence_applied_ops (employee_id, request_id, prior_status, prior_detachment_id, applied_status, applied_detachment_id, applied_txid, superseded_at)
    values (pg_temp.u(201), pg_temp.u(0), 'on_duty', old.id, 'resigned', null, 9, now());
  return old;
end $$;
create trigger pgtap_late_status_change after delete on public.detachments for each row when (old.id = '29250000-0000-4000-8000-000000000020') execute function pg_temp.late_status_change();
create trigger pgtap_late_ledger_row after delete on public.detachments for each row when (old.id = '29250000-0000-4000-8000-000000000021') execute function pg_temp.late_ledger_row();
set local role service_role;
select is(pg_temp.msg_of(format('select public.merge_detachment_as(%L, %L, %L, %L)', pg_temp.u(20), pg_temp.u(16), pg_temp.u(1), 'pgTAP as-merge site 20')),
  'New records arrived at this store during the merge — nothing was changed. Run it again.', 'deny: a late status change with no other store refuses the merge');
select is(pg_temp.msg_of(format('select public.merge_detachment_as(%L, %L, %L, %L)', pg_temp.u(21), pg_temp.u(16), pg_temp.u(1), 'pgTAP as-merge site 21')),
  'New records arrived at this store during the merge — nothing was changed. Run it again.', 'deny: a late ledger row with no other store refuses the merge');
reset role;
select is((select count(*)::int from public.detachments where id in (pg_temp.u(20), pg_temp.u(21))), 2, 'the NULL-counterpart refusals left both old stores in place');
drop trigger pgtap_late_status_change on public.detachments;
drop trigger pgtap_late_ledger_row on public.detachments;

-- catches (allow): the outbox leg refusing every merge of a store that holds a pending supervisor licence notice whose addressee is not a supervisor of the
-- kept store. merge_detachment supersedes that row and (on purpose) leaves its old store id; the wrapper must recognise it by its recorded before-image.
set local session_replication_role = replica;
insert into public.doc201_licence_notice_outbox (stage, recipient_role, recipient_user_id, detachment_id, channel, batch_key, batch_day, state)
  values ('expired', 'supervisor', pg_temp.u(2), pg_temp.u(22), 'in_app', format('manual:%s', pg_temp.u(9501)), '2026-12-01', 'pending');
set local session_replication_role = origin;
set local role service_role;
select lives_ok(format('select public.merge_detachment_as(%L, %L, %L, %L)', pg_temp.u(22), pg_temp.u(23), pg_temp.u(1), 'pgTAP as-merge site 22'), 'allow: a merge that supersedes a pending supervisor notice goes through');
reset role;
select is((select state || '/' || suppressed_reason || '/' || (detachment_id = pg_temp.u(22))::text from public.doc201_licence_notice_outbox where batch_key = format('manual:%s', pg_temp.u(9501))), 'suppressed/superseded/true', 'the superseded notice ends suppressed and keeps the old store id (recorded, so not a late arrival)');

-- catches (deny): a supervisor notice naming the old store that merge_detachment neither recorded nor left as a terminal twin (written while the merge ran)
create function pg_temp.late_outbox_row() returns trigger language plpgsql as $$
begin
  insert into public.doc201_licence_notice_outbox (stage, recipient_role, recipient_user_id, detachment_id, channel, batch_key, batch_day, state)
    values ('expired', 'supervisor', pg_temp.u(2), old.id, 'in_app', format('manual:%s', pg_temp.u(9502)), '2026-12-01', 'pending');
  return old;
end $$;
create trigger pgtap_late_outbox_row after delete on public.detachments for each row when (old.id = '29250000-0000-4000-8000-000000000024') execute function pg_temp.late_outbox_row();
set local role service_role;
select is(pg_temp.msg_of(format('select public.merge_detachment_as(%L, %L, %L, %L)', pg_temp.u(24), pg_temp.u(25), pg_temp.u(1), 'pgTAP as-merge site 24')),
  'New records arrived at this store during the merge — nothing was changed. Run it again.', 'deny: a late supervisor notice naming the deleted store refuses the merge');
reset role;
select is((select count(*)::int from public.detachments where id = pg_temp.u(24)), 1, 'the refused outbox merge left the old store in place');
drop trigger pgtap_late_outbox_row on public.detachments;

-- catches (deny / allow): a filing written at a store that no longer exists (a write that waited for a merge, or a stale form) committing a dangling reference
select is(pg_temp.msg_of(format('insert into public.employee_document_records (id, employee_id, document_type_id, filing_site_id) select %L, %L, t.id, %L from public.document_types t limit 1', pg_temp.u(702), pg_temp.u(201), pg_temp.u(998))),
  'That store no longer exists — it may have just been merged into another. Refresh the page and try again.', 'deny: a filing naming a store that does not exist is refused');
select is(pg_temp.msg_of(format('insert into public.employee_document_records (id, employee_id, document_type_id, filing_site_id) select %L, %L, t.id, %L from public.document_types t limit 1', pg_temp.u(703), pg_temp.u(201), pg_temp.u(16))),
  'no error', 'allow: a filing naming an existing store is written');
select is(pg_temp.sqlstate_of(format('update public.employee_document_records set filing_site_id = %L where id = %L', pg_temp.u(998), pg_temp.u(703))), 'P0001', 'deny: moving a filing to a store that does not exist is refused');
select is(pg_temp.sqlstate_of(format('update public.employee_document_records set filing_site_id = %L where id = %L', pg_temp.u(16), pg_temp.u(703))), 'no error', 'allow: re-saving a filing at the same existing store passes');
select ok(not has_function_privilege('authenticated', 'public.edr_filing_site_exists()', 'EXECUTE') and not has_function_privilege('service_role', 'public.edr_filing_site_exists()', 'EXECUTE'), 'the trigger function is closed to session roles');

-- The resignation letter's store is not typed by the caller: edr_resignation_filing derives filing_site_id from employees.detachment_id. A letter written
-- for a guard whose store the merge just removed (the read of employees raced the merge) must be refused too. Simulated by pointing the guard at a store
-- id that does not exist (replica mode skips the employees foreign key).
set local session_replication_role = replica;
insert into public.employees (id, employee_type, status, full_name, guard_code, detachment_id) values
  (pg_temp.u(203), 'guard', 'on_duty', 'pgTAP as-merge guard 3', 'PGT-MGA-203', pg_temp.u(997)),
  (pg_temp.u(204), 'guard', 'on_duty', 'pgTAP as-merge guard 4', 'PGT-MGA-204', pg_temp.u(16));
set local session_replication_role = origin;
-- catches (deny): the guard trigger firing BEFORE edr_resignation_filing (trigger names fire in alphabetical order) and so checking a NULL store, then
-- the resignation trigger filling in the removed store unchecked
select is(pg_temp.msg_of(format('insert into public.employee_document_records (id, employee_id, document_type_id, expiry_date) select %L, %L, t.id, %L from public.document_types t where t.key = %L', pg_temp.u(704), pg_temp.u(203), current_date + 30, 'resignation_letter')),
  'That store no longer exists — it may have just been merged into another. Refresh the page and try again.', 'deny: a resignation letter whose derived store no longer exists is refused');
-- catches (allow): the same letter for a guard at an existing store is written and filed at that store
select is(pg_temp.msg_of(format('insert into public.employee_document_records (id, employee_id, document_type_id, expiry_date) select %L, %L, t.id, %L from public.document_types t where t.key = %L', pg_temp.u(705), pg_temp.u(204), current_date + 30, 'resignation_letter')),
  'no error', 'allow: a resignation letter for a guard at an existing store is written');
select is((select filing_site_id from public.employee_document_records where id = pg_temp.u(705)), pg_temp.u(16), 'the letter is filed at the guard''s store');
-- catches (deny): the guard trigger firing only on `update of filing_site_id`, so a last-day correction (an update of expiry_date only) that re-derives
-- the store from a guard whose store was removed writes a dangling filing_site_id unchecked
set local session_replication_role = replica;
update public.employees set detachment_id = pg_temp.u(997) where id = pg_temp.u(204);
set local session_replication_role = origin;
select is(pg_temp.msg_of(format('update public.employee_document_records set expiry_date = %L where id = %L', current_date + 31, pg_temp.u(705))),
  'That store no longer exists — it may have just been merged into another. Refresh the page and try again.', 'deny: a last-day correction that re-derives a removed store is refused');
select is((select filing_site_id from public.employee_document_records where id = pg_temp.u(705)), pg_temp.u(16), 'the refused correction left the letter filed at its old store');

select * from finish();
rollback;
