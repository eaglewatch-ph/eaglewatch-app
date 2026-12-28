-- Proof for migration 20270108100300_resignation_filing.sql (#2607 PR 1): the resignation letter's filing identity, the automatic Pending
-- Resignation label, the employment epoch, the guards and the grants. Run by `supabase test db`; everything rolls back, synthetic fixtures only.
-- The two-session lock proofs are scripts/sql-arms/20270108100300-resignation-tag-race.mjs.
-- pgTAP runs as the owner: every deny test below SETs ROLE (authenticated / service_role / anon) so the grants and the provenance guard
-- (which keys on current_user) are really exercised.
begin;
create extension if not exists pgtap with schema extensions;
select plan(131);

insert into auth.users (id, email, aud, role) values
  ('e5a00000-0000-4000-b000-000000000001', 'pgtap-rs-a@pgtap.invalid', 'authenticated', 'authenticated'),
  ('e5a00000-0000-4000-b000-000000000002', 'pgtap-rs-b@pgtap.invalid', 'authenticated', 'authenticated'),
  ('e5a00000-0000-4000-b000-000000000003', 'pgtap-rs-sa@pgtap.invalid', 'authenticated', 'authenticated'),
  ('e5a00000-0000-4000-b000-000000000004', 'pgtap-rs-sup@pgtap.invalid', 'authenticated', 'authenticated');
update public.profiles set roles = array['admin'], admin_classifications = array['deployment'], status = 'active', full_name = 'RS A' where id = 'e5a00000-0000-4000-b000-000000000001';
update public.profiles set roles = array['admin'], admin_classifications = array['deployment'], status = 'active', full_name = 'RS B' where id = 'e5a00000-0000-4000-b000-000000000002';
update public.profiles set roles = array['sa'], status = 'active', full_name = 'RS SA' where id = 'e5a00000-0000-4000-b000-000000000003';
update public.profiles set roles = array['supervisor'], status = 'active', full_name = 'RS SUP' where id = 'e5a00000-0000-4000-b000-000000000004';

insert into public.clients (id, name) values ('e5a00000-0000-4000-8000-0000000000d1', 'pgTAP RS Client');
insert into public.detachments (id, name, area, city, client_id, start_date)
  values ('e5a00000-0000-4000-8000-000000000001', 'pgTAP RS D1', 'NCR', 'Pgtap City', 'e5a00000-0000-4000-8000-0000000000d1', '2025-01-01');
-- these stand for existing types, open to the in-scope supervisor: a new type is HR-only unless said otherwise
insert into public.document_types (id, key, label, requires_expiry, hr_only) values ('e5a00000-0000-4000-8000-00000000a001', 'pgtap_rs_other', 'pgTAP RS other', true, false);

create function pg_temp.uid(n int) returns uuid language sql immutable as $$ select ('e5a00000-0000-4000-b000-' || lpad(n::text, 12, '0'))::uuid $$;
create function pg_temp.eid(n int) returns uuid language sql immutable as $$ select ('e5a00000-0000-4000-9000-' || lpad(n::text, 12, '0'))::uuid $$;
create function pg_temp.today() returns date language sql as $$ select (now() at time zone 'Asia/Manila')::date $$;
create function pg_temp.lt() returns uuid language sql stable as $$ select id from public.document_types where key = 'resignation_letter' $$;
create function pg_temp.ot() returns uuid language sql immutable as $$ select 'e5a00000-0000-4000-8000-00000000a001'::uuid $$;
create function pg_temp.lbl() returns uuid language sql stable as $$ select id from public.non_conforming_tag_labels where system_key = 'demand_pending_resignation' $$;

insert into public.employees (id, employee_type, status, detachment_id, first_name, last_name)
select pg_temp.eid(n), 'guard', case when n in (7, 24) then 'resigned' else 'on_duty' end, 'e5a00000-0000-4000-8000-000000000001', 'pgtap', 'rs-' || n
  from generate_series(1, 24) n;
-- the supervisor account (user 4) supervises D1, where every fixture guard works (#2697: audit rows and scans are read per detachment)
insert into public.employees (id, employee_type, status, detachment_id, first_name, last_name, user_id)
values (pg_temp.eid(900), 'supervisor', 'on_duty', null, 'pgtap', 'rs-sup', pg_temp.uid(4));
insert into public.detachment_supervisors (detachment_id, employee_id, position)
values ('e5a00000-0000-4000-8000-000000000001', pg_temp.eid(900), 'Supervisor');

-- the wrapper calls (the app's shape); one record per employee in these tests
create function pg_temp.w_ins(emp int, exp date, actor uuid, typ uuid default null) returns jsonb language sql as $$
  select public.doc201_manual_record_write_as(jsonb_build_object('op', 'insert', 'doc201_type_ids', '[]'::jsonb, 'employee_id', pg_temp.eid(emp),
    'row', jsonb_build_object('document_type_id', coalesce(typ, pg_temp.lt()), 'document_number', null, 'issue_date', null, 'expiry_date', exp, 'remarks', null,
                              'updated_by', actor, 'created_by', actor)), actor) $$;
create function pg_temp.w_upd(emp int, exp date, actor uuid, typ uuid default null, seen boolean default null) returns jsonb language plpgsql as $$
declare r public.employee_document_records;
begin
  select * into r from public.employee_document_records where employee_id = pg_temp.eid(emp);
  return public.doc201_manual_record_write_as(jsonb_build_object('op', 'update', 'id', r.id, 'doc201_type_ids', '[]'::jsonb,
    'prev', jsonb_build_object('employee_id', r.employee_id, 'document_type_id', r.document_type_id, 'expiry_date', r.expiry_date),
    'row', jsonb_build_object('document_type_id', coalesce(typ, r.document_type_id), 'document_number', null, 'issue_date', null, 'expiry_date', exp, 'remarks', null, 'updated_by', actor),
    'reset_reminders', false) || case when seen is null then '{}'::jsonb else jsonb_build_object('seen_letter_live', seen) end, actor);
end $$;
create function pg_temp.w_del(emp int, actor uuid) returns jsonb language sql as $$
  select public.doc201_manual_record_write_as(jsonb_build_object('op', 'delete', 'doc201_type_ids', '[]'::jsonb,
    'id', (select id from public.employee_document_records where employee_id = pg_temp.eid(emp))), actor) $$;
create function pg_temp.rec(emp int) returns public.employee_document_records language sql as $$ select r from public.employee_document_records r where employee_id = pg_temp.eid(emp) $$;
create function pg_temp.open_tags(emp int) returns bigint language sql as $$
  select count(*) from public.non_conforming_tags where employee_id = pg_temp.eid(emp) and label_id = pg_temp.lbl() and resolved_at is null $$;
create function pg_temp.all_tags(emp int) returns bigint language sql as $$
  select count(*) from public.non_conforming_tags where employee_id = pg_temp.eid(emp) and label_id = pg_temp.lbl() $$;
create function pg_temp.activate() returns void language plpgsql as $$
begin
  alter table public.document_types disable trigger document_types_resignation_guard;
  update public.document_types set is_active = true where key = 'resignation_letter';
  alter table public.document_types enable trigger document_types_resignation_guard;
end $$;
create function pg_temp.as_user(n int) returns void language sql as $$
  select set_config('request.jwt.claims', '{"sub":"' || pg_temp.uid(n) || '","role":"authenticated"}', true) $$;

-- ---- T10 (inactive half) + T12 grants: before the type is switched on -------------------------------------------------------------
select is((select is_active from public.document_types where key = 'resignation_letter'), true, 'T10a. after migration D the seeded resignation_letter type is ACTIVE');
select lives_ok($$ update public.document_types set is_active = false where key = 'resignation_letter' $$, 'T10a2. deactivation is always allowed');
-- activation refused before D: the public run absent (a catalog editor must not switch letters on before the code and #2772 are live)
drop function public.resignation_overdue_movement_run(date);
select throws_ok($$ update public.document_types set is_active = true where key = 'resignation_letter' $$, '22023', 'resignation_type_not_ready',
  'T10b. activation is refused while resignation_overdue_movement_run is absent (before D it can never be switched on)');
create function public.resignation_overdue_movement_run(p_today date) returns jsonb language sql volatile security definer set search_path = public
  as $$ select public._resignation_overdue_movement_impl(p_today) $$;
revoke all on function public.resignation_overdue_movement_run(date) from public, anon, authenticated;
grant execute on function public.resignation_overdue_movement_run(date) to service_role;
select ok(not has_function_privilege('anon', 'public.resignation_overdue_movement_run(date)', 'EXECUTE') and not has_function_privilege('authenticated', 'public.resignation_overdue_movement_run(date)', 'EXECUTE')
      and has_function_privilege('service_role', 'public.resignation_overdue_movement_run(date)', 'EXECUTE'),
  'T10b2. the public run is EXECUTE for service_role only');
select lives_ok($$ update public.document_types set is_active = true where key = 'resignation_letter' $$, 'T10b3. with both runs present activation is allowed');
select lives_ok($$ update public.document_types set is_active = false where key = 'resignation_letter' $$, 'T10b4. and the type goes back to inactive for the checks below');
select throws_ok($$ select pg_temp.w_ins(1, pg_temp.today() + 30, pg_temp.uid(1)) $$, '22023', 'resignation_type_inactive',
  'T10c. a filing while the type is inactive is refused');
select throws_ok($$ update public.document_types set reminder_days = array[60, 30, 7] where key = 'resignation_letter' $$, '22023', 'resignation_type_locked', 'T10d. reminder_days cannot be edited');
select throws_ok($$ update public.document_types set requires_expiry = false where key = 'resignation_letter' $$, '22023', 'resignation_type_locked', 'T10e. requires_expiry cannot be edited');
select throws_ok($$ update public.document_types set key = 'resignation_x' where key = 'resignation_letter' $$, '22023', 'resignation_type_locked', 'T10f. the key cannot be edited');
select throws_ok($$ delete from public.document_types where key = 'resignation_letter' $$, '22023', 'resignation_type_locked', 'T10g. the type cannot be deleted');
select lives_ok($$ update public.document_types set label = 'Resignation letter (renamed)' where key = 'resignation_letter' $$, 'T10h. the label can be renamed');
select lives_ok($$ update public.document_types set is_active = false where key = 'resignation_letter' $$, 'T10i. deactivation stays allowed (recovery)');
select throws_ok($$ update public.non_conforming_tag_labels set active = false where system_key = 'demand_pending_resignation' $$, '22023', 'nct_label_required',
  'T10j. the locked Pending Resignation label cannot be deactivated (Demand would lose every letter)');

select ok(not has_function_privilege('anon', 'public.doc201_manual_record_write_as(jsonb,uuid)', 'EXECUTE')
      and not has_function_privilege('authenticated', 'public.doc201_manual_record_write_as(jsonb,uuid)', 'EXECUTE')
      and has_function_privilege('service_role', 'public.doc201_manual_record_write_as(jsonb,uuid)', 'EXECUTE'), 'T12a. the wrapper: service_role only');
select is((select count(*) from pg_proc p join pg_namespace n on n.oid = p.pronamespace
            where n.nspname = 'public' and p.oid is distinct from to_regprocedure('public.resignation_overdue_movement_run(date)') and p.proname not in ('resignation_notice_run', 'resignation_hr_users', 'resignation_sweep_actor_ok', 'resignation_section_edit_ok', 'resignation_movement_staff_users', 'resignation_person_waiting') and (p.proname like 'resignation\_%' or p.proname in ('edr_resignation_filing', 'edr_resignation_delete_lock', 'edr_resignation_reconcile',
                    'employees_resignation_epoch', 'edr_resignation_scan_live', 'nct_source_guard', 'nct_reopen_guard', 'nct_label_required_guard', 'document_types_resignation_guard'))
              and (has_function_privilege('anon', p.oid, 'EXECUTE') or has_function_privilege('authenticated', p.oid, 'EXECUTE') or has_function_privilege('service_role', p.oid, 'EXECUTE'))),
          0::bigint, 'T12b. no new function (helpers, reconcile, triggers) is executable by anon, authenticated or service_role');

-- ---- from here the type is switched on (the test-only way: the catalog guard is paused inside this transaction) --------------------
select pg_temp.activate();

-- T1: a manual add with a last day through the wrapper adds ONE automatic tag attributed to the actor
select lives_ok($$ select pg_temp.w_ins(1, pg_temp.today() + 30, pg_temp.uid(1)) $$, 'T1a. a letter with a last day is saved through the wrapper');
select is(pg_temp.open_tags(1), 1::bigint, 'T1b. exactly one open Pending Resignation tag');
select is((select tagged_by from public.non_conforming_tags where employee_id = pg_temp.eid(1) and resolved_at is null), pg_temp.uid(1), 'T1c. the tag is attributed to the saving user (A)');
select is((select source_filing_id from public.non_conforming_tags where employee_id = pg_temp.eid(1) and resolved_at is null), (pg_temp.rec(1)).filing_id, 'T1d. the tag carries the letter''s filing id');
select ok((pg_temp.rec(1)).filing_id is not null and (pg_temp.rec(1)).filing_epoch = 0 and (pg_temp.rec(1)).filing_site_id = 'e5a00000-0000-4000-8000-000000000001' and (pg_temp.rec(1)).filed_at is not null,
  'T1e. the filing identity is minted (epoch 0, the guard''s site, filed_at)');

-- T2: no last day, no letter (manual insert via the wrapper and a bulk-style raw insert)
select throws_ok($$ select pg_temp.w_ins(2, null, pg_temp.uid(1)) $$, '22023', 'resignation_last_day_required', 'T2a. the wrapper refuses a letter without a last day');
select throws_ok($$ insert into public.employee_document_records (employee_id, document_type_id, expiry_date) values (pg_temp.eid(2), pg_temp.lt(), null) $$,
  '22023', 'resignation_last_day_required', 'T2b. a bulk-style insert without a last day is refused at the table');

-- T3: a fileless letter, then a file-only attach: not a filing event
select pg_temp.w_ins(2, pg_temp.today() + 20, pg_temp.uid(1));
create temp table t3 as select (pg_temp.rec(2)).filing_id as f, (pg_temp.rec(2)).filed_at as fa, (select id from public.non_conforming_tags where employee_id = pg_temp.eid(2) and resolved_at is null) as tg;
update public.employee_document_records set file_path = pg_temp.eid(2) || '/letter.pdf', file_name = 'letter.pdf', file_size = 10, mime_type = 'application/pdf', updated_by = pg_temp.uid(1)
 where employee_id = pg_temp.eid(2);
select is((pg_temp.rec(2)).filing_id, (select f from t3), 'T3a. attaching the file keeps the filing id');
select is((pg_temp.rec(2)).filed_at, (select fa from t3), 'T3b. ... and filed_at');
select is((select array_agg(id) from public.non_conforming_tags where employee_id = pg_temp.eid(2) and label_id = pg_temp.lbl()), array[(select tg from t3)], 'T3c. ... and the same single tag, no second one');

-- T4: correction keeps the identity; a type change away from the letter is refused (R3-B1..B3); delete by B resolves as B
select pg_temp.w_ins(3, pg_temp.today() + 30, pg_temp.uid(1));
create temp table t4 as select (pg_temp.rec(3)).filing_id as f, (pg_temp.rec(3)).filed_at as fa, (pg_temp.rec(3)).generation as g,
  (select id from public.non_conforming_tags where employee_id = pg_temp.eid(3) and resolved_at is null) as tg;
select pg_temp.w_upd(3, pg_temp.today() + 45, pg_temp.uid(1));
select is((pg_temp.rec(3)).filing_id, (select f from t4), 'T4a. a correction of a live filing keeps filing_id');
select is((pg_temp.rec(3)).filed_at, (select fa from t4), 'T4b. ... and filed_at');
select isnt((pg_temp.rec(3)).generation, (select g from t4), 'T4c. ... while the register still mints a new generation (reminders re-arm)');
select is((select array_agg(id) from public.non_conforming_tags where employee_id = pg_temp.eid(3) and resolved_at is null), array[(select tg from t4)], 'T4d. ... and the same tag stays open');
select throws_ok($$ select pg_temp.w_upd(3, pg_temp.today() + 45, pg_temp.uid(1), pg_temp.ot()) $$, '22023', 'resignation_type_change_forbidden',
  'T4e. a letter cannot change type to another type (its scan would stay in the letter folder under an ordinary key)');
select ok((pg_temp.rec(3)).document_type_id = pg_temp.lt() and (pg_temp.rec(3)).filing_id = (select f from t4) and pg_temp.open_tags(3) = 1,
  'T4f. ... and the refused change left the record a letter with the same filing and its open tag');
select pg_temp.w_del(3, pg_temp.uid(2));
select is((select count(*) from public.employee_document_records where employee_id = pg_temp.eid(3)), 0::bigint, 'T4j. the letter is deleted');
select is(pg_temp.open_tags(3), 0::bigint, 'T4k. ... its automatic tag is resolved');
select is((select resolved_by from public.non_conforming_tags where employee_id = pg_temp.eid(3) and source_filing_id = (select f from t4)), pg_temp.uid(2), 'T4l. ... by the user who deleted it (B)');

-- T5: exit resolves + bumps the epoch; a rehire does not revive an old letter; a genuine new last day is a new filing; exit undo + same future day revives
select pg_temp.w_ins(4, pg_temp.today() - 5, pg_temp.uid(1));
select is(pg_temp.open_tags(4), 1::bigint, 'T5a. fixture: a live letter with a (past) last day has its tag');
update public.employees set status = 'resigned' where id = pg_temp.eid(4);
select is(pg_temp.open_tags(4), 0::bigint, 'T5b. the exit resolves the automatic tag');
select is((select epoch from public.employee_resignation_epochs where employee_id = pg_temp.eid(4)), 1, 'T5c. ... and bumps the epoch to 1');
update public.employees set status = 'on_duty' where id = pg_temp.eid(4);
select is((select epoch from public.employee_resignation_epochs where employee_id = pg_temp.eid(4)), 2, 'T5d. the rehire bumps it again');
select throws_ok($$ update public.employee_document_records set file_path = pg_temp.eid(4) || '/l.pdf', file_name = 'l.pdf', file_size = 1, mime_type = 'application/pdf' where employee_id = pg_temp.eid(4) $$,
  '22023', 'resignation_letter_not_live', 'T5e0. after the rehire a scan cannot be put on the OLD letter (not live) until a new last day is filed');
select is(pg_temp.open_tags(4), 0::bigint, 'T5e. after the rehire a file edit of the old letter adds no tag');
select pg_temp.w_upd(4, pg_temp.today() - 5, pg_temp.uid(1));
select is(pg_temp.open_tags(4), 0::bigint, 'T5f. an unchanged re-save of a PAST last day stays dead');
select pg_temp.w_upd(4, pg_temp.today() + 40, pg_temp.uid(1));
select is(pg_temp.open_tags(4), 1::bigint, 'T5g. a genuine new last day on the old row is a new filing with a tag');
select is((pg_temp.rec(4)).filing_epoch, 2, 'T5h. ... in the current epoch');
-- exit -> undo through the real function -> the same future day re-saved (the exit is dated the run day: the undo only
-- proves an episode ended within 45 days of the effective date, so a fixed date would age out)
select pg_temp.w_ins(5, pg_temp.today() + 25, pg_temp.uid(1));
insert into public.guard_movement_reports (id, guard_id, detachment_id, movement_type, effective_date, review_status, submitted_by, applied_to_status, prior_status, prior_detachment_id)
values ('e5a00000-0000-4000-8000-0000000000f1', pg_temp.eid(5), 'e5a00000-0000-4000-8000-000000000001', 'resigned', pg_temp.today(), 'acknowledged', pg_temp.uid(1), true, 'on_duty', 'e5a00000-0000-4000-8000-000000000001');
update public.employees set status = 'resigned' where id = pg_temp.eid(5);
create temp table t5epi as select id from public.employee_employment_episodes where employee_id = pg_temp.eid(5) and exit_reason = 'resigned';
select pg_temp.as_user(1);
create temp table t5undo as select * from public.bulk_undo_guard_movement_rows(array['e5a00000-0000-4000-8000-0000000000f1'::uuid], array[(select id from t5epi)]);
select is((select status from public.employees where id = pg_temp.eid(5)), 'on_duty', 'T5i. the exit is undone through bulk_undo_guard_movement_rows');
select is((select epoch from public.employee_resignation_epochs where employee_id = pg_temp.eid(5)), 2, 'T5j. exit + undo moved the epoch twice');
select is(pg_temp.open_tags(5), 0::bigint, 'T5k. the old filing is dead after the undo (no tag yet)');
select pg_temp.w_upd(5, pg_temp.today() + 25, pg_temp.uid(1));
select is(pg_temp.open_tags(5), 1::bigint, 'T5l. an unchanged re-save of the same FUTURE last day revives the letter as a new filing with a tag');
-- the editor's view of liveness: a save from a dialog that saw a LIVE letter must miss once an exit + rehire made it dead (no new filing, no tag)
select pg_temp.w_ins(17, pg_temp.today() + 25, pg_temp.uid(1));
update public.employees set status = 'resigned' where id = pg_temp.eid(17);
update public.employees set status = 'on_duty' where id = pg_temp.eid(17);
select is((pg_temp.w_upd(17, pg_temp.today() + 25, pg_temp.uid(1), null, true)) -> 'row', 'null'::jsonb, 'T5m. a remarks-only save from an editor that saw a LIVE letter misses after an exit + rehire');
select is(pg_temp.open_tags(17), 0::bigint, 'T5n. ... and no new filing / Pending Resignation tag was created');
select is((pg_temp.rec(17)).filing_epoch, 0, 'T5o. ... the stored filing is untouched (still the first employment)');
select isnt((pg_temp.w_upd(17, pg_temp.today() + 25, pg_temp.uid(1), null, false)) -> 'row', 'null'::jsonb, 'T5p. an editor that saw the letter NOT live still revives it (the documented rule)');

-- T15: overdue_cycle
select pg_temp.w_ins(6, pg_temp.today() - 10, pg_temp.uid(1));
select is((pg_temp.rec(6)).overdue_cycle, 0, 'T15a. a new filing starts at overdue_cycle 0');
select pg_temp.w_upd(6, pg_temp.today() - 3, pg_temp.uid(1));
select is((pg_temp.rec(6)).overdue_cycle, 0, 'T15b. past -> another past does not re-arm the overdue alert');
select pg_temp.w_upd(6, pg_temp.today() + 10, pg_temp.uid(1));
select is((pg_temp.rec(6)).overdue_cycle, 1, 'T15c. past -> future opens one more overdue cycle (ruling e)');
select pg_temp.w_upd(6, pg_temp.today() + 20, pg_temp.uid(1));
select is((pg_temp.rec(6)).overdue_cycle, 1, 'T15d. future -> a later future does not');

-- T6: a historical letter entered while terminal is never live, before or after a rehire
select pg_temp.w_ins(7, pg_temp.today() + 15, pg_temp.uid(1));
select is(pg_temp.all_tags(7), 0::bigint, 'T6a. a letter entered for a guard who already left adds no tag');
update public.employees set status = 'on_duty' where id = pg_temp.eid(7);
select is(pg_temp.all_tags(7), 0::bigint, 'T6b. ... and none after a rehire');
select is(public.resignation_filing_live(pg_temp.rec(7)), false, 'T6c. ... the old letter is not live');

-- T7: an existing hand tag blocks the automatic one and survives the letter's deletion
insert into public.non_conforming_tags (employee_id, label_id, tagged_by) values (pg_temp.eid(8), pg_temp.lbl(), pg_temp.uid(2));
select pg_temp.w_ins(8, pg_temp.today() + 15, pg_temp.uid(1));
select is((select count(*) from public.non_conforming_tags where employee_id = pg_temp.eid(8) and resolved_at is null and source_filing_id is null), 1::bigint, 'T7a. the hand tag stays the only open tag');
select pg_temp.w_del(8, pg_temp.uid(1));
select is(pg_temp.open_tags(8), 1::bigint, 'T7b. deleting the letter leaves the hand tag open');

-- T8: a staff relabel of an automatic tag hands it to staff
select pg_temp.w_ins(9, pg_temp.today() + 15, pg_temp.uid(1));
set local role authenticated;
select pg_temp.as_user(1);
update public.non_conforming_tags set label_id = (select id from public.non_conforming_tag_labels where label = 'No ID') where employee_id = pg_temp.eid(9) and source_filing_id is not null;
reset role;
select is((select source_filing_id from public.non_conforming_tags where employee_id = pg_temp.eid(9)), null, 'T8a. the relabelled tag has no source filing any more');
select pg_temp.w_del(9, pg_temp.uid(1));
select is((select count(*) from public.non_conforming_tags where employee_id = pg_temp.eid(9) and resolved_at is null), 1::bigint, 'T8b. deleting the letter leaves the relabelled tag open');

-- T9: provenance and the one-open-tag index, under REAL roles
set local role authenticated;
select pg_temp.as_user(1);
select throws_ok($$ insert into public.non_conforming_tags (employee_id, label_id, tagged_by, source_filing_id) values (pg_temp.eid(10), (select id from public.non_conforming_tag_labels where label = 'No ID'), pg_temp.uid(1), gen_random_uuid()) $$,
  '42501', 'nct_source_forbidden', 'T9a. an admin session cannot forge source_filing_id on insert');
select throws_ok($$ update public.non_conforming_tags set source_filing_id = gen_random_uuid() where employee_id = pg_temp.eid(1) and resolved_at is null $$,
  '42501', 'nct_source_forbidden', 'T9b. ... nor change it on an automatic tag');
reset role;
set local role service_role;
select throws_ok($$ insert into public.non_conforming_tags (employee_id, label_id, tagged_by, source_filing_id) values (pg_temp.eid(10), (select id from public.non_conforming_tag_labels where label = 'No ID'), 'e5a00000-0000-4000-b000-000000000001', gen_random_uuid()) $$,
  '42501', 'nct_source_forbidden', 'T9c. the service role cannot forge it either');
reset role;
select throws_ok($$ insert into public.non_conforming_tags (employee_id, label_id, tagged_by) values (pg_temp.eid(1), pg_temp.lbl(), pg_temp.uid(2)) $$,
  '23505', null, 'T9d. a second open Pending Resignation tag for one guard is refused by the index');
select lives_ok($$ insert into public.non_conforming_tags (employee_id, label_id, tagged_by, resolved_at, resolved_by) values (pg_temp.eid(1), pg_temp.lbl(), pg_temp.uid(2), now(), pg_temp.uid(2)) $$,
  'T9e. ... while a resolved one is fine (history)');

-- T11: the actor never leaks between calls of one transaction (no session claims, like the service role)
select set_config('request.jwt.claims', '', true);
select pg_temp.w_ins(11, pg_temp.today() + 15, pg_temp.uid(1));
select pg_temp.w_ins(12, pg_temp.today() + 15, pg_temp.uid(2));
select public.doc201_manual_record_write(jsonb_build_object('op', 'insert', 'doc201_type_ids', '[]'::jsonb, 'employee_id', pg_temp.eid(13),
  'row', jsonb_build_object('document_type_id', pg_temp.lt(), 'document_number', null, 'issue_date', null, 'expiry_date', pg_temp.today() + 15, 'remarks', null)));
select is((select tagged_by from public.non_conforming_tags where employee_id = pg_temp.eid(11)), pg_temp.uid(1), 'T11a. the first call is attributed to A');
select is((select tagged_by from public.non_conforming_tags where employee_id = pg_temp.eid(12)), pg_temp.uid(2), 'T11b. the second to B');
select is((select tagged_by from public.non_conforming_tags where employee_id = pg_temp.eid(13)), '00000000-0000-0000-0000-0000000005a5'::uuid, 'T11c. a write with no session and no actor falls back to the system actor');
select is(current_setting('ew.actor', true), '', 'T11d. the actor setting is cleared after the wrapper returns');

-- T14: a legacy guard with no episode; episode-only repairs change nothing; the real rehire kills the old letter
delete from public.employee_employment_episodes where employee_id = pg_temp.eid(14);
select pg_temp.w_ins(14, pg_temp.today() + 30, pg_temp.uid(1));
create temp table t14 as select id from public.non_conforming_tags where employee_id = pg_temp.eid(14) and resolved_at is null;
select is((select count(*) from t14), 1::bigint, 'T14a. a legacy guard with no open episode files a letter and gets the tag');
insert into public.employee_employment_episodes (employee_id, start_date, source) values (pg_temp.eid(14), '2026-01-01', 'movement');
delete from public.employee_employment_episodes where employee_id = pg_temp.eid(14);
select is((select array_agg(id) from public.non_conforming_tags where employee_id = pg_temp.eid(14) and resolved_at is null), (select array_agg(id) from t14), 'T14b. an episode insert + delete (no status change) leaves the same tag open');
select is(public.resignation_filing_live(pg_temp.rec(14)), true, 'T14c. ... and the letter live');
update public.employees set status = 'resigned' where id = pg_temp.eid(14);
update public.employees set status = 'on_duty' where id = pg_temp.eid(14);
select is(public.resignation_filing_live(pg_temp.rec(14)), false, 'T14d. a rehire through the real status change makes the old letter not live');
select is(pg_temp.open_tags(14), 0::bigint, 'T14e. ... with no open tag');

-- T13: provenance cannot be detached or revived by hand (R1-B3 / R1-B4), and the locked label keeps its id (R1-B5)
select pg_temp.w_ins(18, pg_temp.today() + 20, pg_temp.uid(1));
select pg_temp.w_ins(19, pg_temp.today() + 20, pg_temp.uid(1));
select pg_temp.w_del(19, pg_temp.uid(1));
select pg_temp.w_ins(20, pg_temp.today() + 20, pg_temp.uid(1));
-- R2-B4: a letter filed, then an exit + rehire: the filing row still exists but is not live; the reconcile resolved its tag
select pg_temp.w_ins(21, pg_temp.today() + 20, pg_temp.uid(1));
update public.employees set status = 'resigned' where id = pg_temp.eid(21);
update public.employees set status = 'on_duty' where id = pg_temp.eid(21);
set local role authenticated;
select pg_temp.as_user(1);
select throws_ok($$ update public.non_conforming_tags set source_filing_id = null where employee_id = pg_temp.eid(18) and resolved_at is null $$,
  '42501', 'nct_source_forbidden', 'T13a. staff cannot clear source_filing_id of an automatic tag while keeping its label');
select throws_ok($$ update public.non_conforming_tags set resolved_at = null, resolved_by = null where employee_id = pg_temp.eid(19) and source_filing_id is not null $$,
  '42501', 'nct_reopen_forbidden', 'T13b. reopening the tag of a deleted letter is refused');
select lives_ok($$ update public.non_conforming_tags set resolved_at = now(), resolved_by = pg_temp.uid(1) where employee_id = pg_temp.eid(20) and source_filing_id is not null $$, 'T13c. staff can resolve an automatic tag by hand');
select throws_ok($$ update public.non_conforming_tags set resolved_at = null, resolved_by = null where employee_id = pg_temp.eid(20) and source_filing_id is not null $$,
  '42501', 'nct_reopen_forbidden', 'T13d. ... and cannot reopen it by hand even while its letter stands (filing the letter again is what brings it back)');
select throws_ok($$ update public.non_conforming_tag_labels set id = gen_random_uuid() where system_key = 'demand_pending_resignation' $$,
  '22023', 'nct_label_required', 'T13e. the locked Pending Resignation label cannot change its id');
select throws_ok($$ update public.non_conforming_tags set resolved_at = null, resolved_by = null where employee_id = pg_temp.eid(21) and source_filing_id is not null $$,
  '42501', 'nct_reopen_forbidden', 'T13f. reopening the tag of a letter that is not live (filed in a previous employment) is refused');
select is((select count(*) from public.non_conforming_tags where employee_id = pg_temp.eid(21) and resolved_at is null), 0::bigint, 'T13g. ... and no open tag is left on the dead filing');
reset role;

-- T14: letter audit rows and letter scans are admin-tier only; every other type keeps its read scope (R1-B1)
select pg_temp.w_ins(16, pg_temp.today() + 30, pg_temp.uid(1), pg_temp.ot());
select throws_ok($$ select pg_temp.w_upd(16, pg_temp.today() + 30, pg_temp.uid(1), pg_temp.lt()) $$, '22023', 'resignation_type_change_forbidden',
  'T4g. another document cannot be changed into a letter (it would keep its scan in a supervisor-readable folder)');
insert into storage.objects (bucket_id, name) values
  ('employee-documents', pg_temp.eid(1) || '/' || pg_temp.lt() || '/x-letter.pdf'),
  ('employee-documents', pg_temp.eid(1) || '/' || pg_temp.ot() || '/x-other.pdf');
set local role authenticated;
select pg_temp.as_user(4);
select is((select count(*) from public.employee_document_records_audit where employee_id = pg_temp.eid(1)), 0::bigint, 'T14a. a supervisor reads no audit row of a resignation letter');
select is((select count(*) from storage.objects where bucket_id = 'employee-documents' and name like pg_temp.eid(1) || '/' || pg_temp.lt() || '/%'), 0::bigint, 'T14b. ... nor a letter scan');
select is((select count(*) from storage.objects where bucket_id = 'employee-documents' and name like pg_temp.eid(1) || '/' || pg_temp.ot() || '/%'), 1::bigint, 'T14c. ... but still reads the scan of another type (a supervisor of the guard''s detachment)');
select cmp_ok((select count(*) from public.employee_document_records_audit where employee_id = pg_temp.eid(16)), '>=', 1::bigint, 'T14d. ... and the audit rows of another type');
select pg_temp.as_user(1);
select cmp_ok((select count(*) from public.employee_document_records_audit where employee_id = pg_temp.eid(1) and new_row ->> 'document_type_id' = pg_temp.lt()::text), '>=', 1::bigint, 'T14e. an admin-tier session reads the letter audit rows');
select is((select count(*) from storage.objects where bucket_id = 'employee-documents' and name like pg_temp.eid(1) || '/%'), 2::bigint, 'T14f. ... and both scans');
reset role;

-- T10 (the rest) with a letter present: deactivation stops filing but delete and a file-only attach stay allowed
select pg_temp.w_ins(15, pg_temp.today() + 30, pg_temp.uid(1));
update public.document_types set is_active = false where key = 'resignation_letter';
select throws_ok($$ select pg_temp.w_upd(15, pg_temp.today() + 31, pg_temp.uid(1)) $$, '22023', 'resignation_type_inactive', 'T10k. a correction while the type is inactive is refused');
select lives_ok($$ update public.employee_document_records set file_path = pg_temp.eid(15) || '/x.pdf', file_name = 'x.pdf', file_size = 1, mime_type = 'application/pdf' where employee_id = pg_temp.eid(15) $$,
  'T10l. a file-only attach while inactive is allowed');
select lives_ok($$ select pg_temp.w_del(15, pg_temp.uid(1)) $$, 'T10m. a delete while inactive is allowed');
select is(pg_temp.open_tags(15), 0::bigint, 'T10n. ... and resolves the tag');

-- T12: the epoch table under real roles
set local role authenticated;
select pg_temp.as_user(1);
select cmp_ok((select count(*) from public.employee_resignation_epochs), '>=', 3::bigint, 'T12c. an admin-tier session reads the epoch table');
select throws_ok($$ insert into public.employee_resignation_epochs (employee_id, epoch) values (pg_temp.eid(16), 9) $$, '42501', null, 'T12d. ... but cannot write it directly');
select throws_ok($$ update public.employee_resignation_epochs set epoch = 9 $$, '42501', null, 'T12e. ... update');
select pg_temp.as_user(3);
select is((select count(*) from public.employee_resignation_epochs), 0::bigint, 'T12f. a plain sa session sees no epoch rows (RLS)');
reset role;
set local role anon;
select throws_ok($$ select count(*) from public.employee_resignation_epochs $$, '42501', null, 'T12g. anon cannot read the epoch table');
reset role;
select is((select count(*) from pg_policies where schemaname = 'public' and tablename = 'employee_resignation_epochs' and cmd = 'SELECT' and qual like '%is_admin_tier%'), 1::bigint, 'T12h. exactly one policy, on is_admin_tier');

-- S: a scan written onto a letter checks liveness inside the write (20270112100200, #2733). The app writes as service_role.
select pg_temp.activate();
select pg_temp.w_ins(22, pg_temp.today() + 30, pg_temp.uid(1));
set local role service_role;
select lives_ok($$ update public.employee_document_records set file_path = pg_temp.eid(22) || '/l/a.pdf', file_name = 'a.pdf' where employee_id = pg_temp.eid(22) $$,
  'S1. ALLOW: a scan written onto a LIVE letter is stored');
reset role;
update public.employees set status = 'resigned' where id = pg_temp.eid(22);
set local role service_role;
select throws_ok($$ update public.employee_document_records set file_path = pg_temp.eid(22) || '/l/b.pdf', file_name = 'b.pdf' where employee_id = pg_temp.eid(22) $$,
  '22023', 'resignation_letter_not_live', 'S2. DENY: a scan written onto a letter whose guard has exited is refused in the write itself (an exit that committed after the app check)');
select lives_ok($$ update public.employee_document_records set file_path = null, file_name = null where employee_id = pg_temp.eid(22) $$,
  'S3. ALLOW: clearing the scan of an ended letter is not refused');
reset role;
select is((select count(*) from public.employee_document_records where employee_id = pg_temp.eid(22) and file_path is null), 1::bigint, 'S4. ... and the refused scan was not stored');
insert into public.employee_document_records (employee_id, document_type_id, expiry_date) values (pg_temp.eid(22), pg_temp.ot(), pg_temp.today() + 90);
select lives_ok($$ update public.employee_document_records set file_path = pg_temp.eid(22) || '/o/c.pdf' where employee_id = pg_temp.eid(22) and document_type_id = pg_temp.ot() $$,
  'S5. ALLOW: another document type of an exited guard keeps taking scans (the guard is the letter only)');
update public.employees set status = 'on_duty' where id = pg_temp.eid(22);
select lives_ok($$ update public.employee_document_records set expiry_date = pg_temp.today() + 40, file_path = pg_temp.eid(22) || '/l/d.pdf' where employee_id = pg_temp.eid(22) and document_type_id = pg_temp.lt() $$,
  'S6. ALLOW: after a rehire, one save with a new last day AND a scan is judged AFTER the filing trigger made it live again');

-- S7/S8: the INSERT of a letter is guarded too (R1-B4): a letter recorded for a guard who already left can be recorded but cannot carry a scan
select throws_ok($$ insert into public.employee_document_records (employee_id, document_type_id, expiry_date, file_path)
  values (pg_temp.eid(24), pg_temp.lt(), pg_temp.today() - 3, pg_temp.eid(24) || '/l/h.pdf') $$, '22023', 'resignation_letter_not_live',
  'S7. DENY: a letter created WITH a scan for a guard who has already left is refused (it is never live)');
select lives_ok($$ insert into public.employee_document_records (employee_id, document_type_id, expiry_date, file_path)
  values (pg_temp.eid(23), pg_temp.lt(), pg_temp.today() + 10, pg_temp.eid(23) || '/l/h.pdf') $$,
  'S8. ALLOW: a letter created with a scan for a guard who is still employed');

-- A: the letter scan attach writer (20270113100300, #2765): employee row -> advisory -> row, one statement, scoped to the record's own employee and the letter type.
insert into public.employees (id, employee_type, status, detachment_id, first_name, last_name)
select pg_temp.eid(n), 'guard', 'on_duty', 'e5a00000-0000-4000-8000-000000000001', 'pgtap', 'rs-' || n from generate_series(25, 28) n;
select pg_temp.w_ins(25, pg_temp.today() + 30, pg_temp.uid(1));
select pg_temp.w_ins(26, pg_temp.today() + 30, pg_temp.uid(1));
insert into public.employee_document_records (employee_id, document_type_id, expiry_date) values (pg_temp.eid(27), pg_temp.ot(), pg_temp.today() + 90);
create function pg_temp.attach_f(rec uuid, emp uuid, gen uuid, f text, fil uuid) returns text language sql as $$
  select public.doc201_letter_attach_file(rec, emp, jsonb_build_object('file_path', f, 'file_name', 'a.pdf', 'file_size', 10, 'mime_type', 'application/pdf'), gen, fil, pg_temp.uid(2)) $$;
-- the app's shape: the caller saw the record's current filing
create function pg_temp.attach(rec uuid, emp uuid, gen uuid, f text) returns text language sql as $$
  select pg_temp.attach_f(rec, emp, gen, f, (select filing_id from public.employee_document_records where id = rec)) $$;
select is(pg_temp.attach((pg_temp.rec(25)).id, pg_temp.eid(25), (pg_temp.rec(25)).generation, pg_temp.eid(25) || '/l/a1.pdf'), 'written',
  'A1a. a scan attached to a LIVE letter at the current generation is written');
select is((pg_temp.rec(25)).file_path, pg_temp.eid(25) || '/l/a1.pdf', 'A1b. ... file_path set');
select is((pg_temp.rec(25)).file_generation, (pg_temp.rec(25)).generation, 'A1c. ... file_generation = the generation the caller saw');
select is((pg_temp.rec(25)).updated_by, pg_temp.uid(2), 'A1d. ... updated_by = the acting admin');
select is(pg_temp.attach((pg_temp.rec(25)).id, pg_temp.eid(25), gen_random_uuid(), pg_temp.eid(25) || '/l/a2.pdf'), 'stale',
  'A2a. a moved generation answers stale (a stale attach must never overwrite a newer scan)');
select is((pg_temp.rec(25)).file_path, pg_temp.eid(25) || '/l/a1.pdf', 'A2b. ... the file columns are unchanged');
update public.employees set status = 'resigned' where id = pg_temp.eid(26);
select throws_ok($$ select pg_temp.attach((pg_temp.rec(26)).id, pg_temp.eid(26), (pg_temp.rec(26)).generation, pg_temp.eid(26) || '/l/a3.pdf') $$,
  '22023', 'resignation_letter_not_live', 'A3. DENY: the letter of a guard who has exited takes no scan (the trigger refusal passes through)');
select is(pg_temp.attach((pg_temp.rec(27)).id, pg_temp.eid(27), (pg_temp.rec(27)).generation, pg_temp.eid(27) || '/o/a4.pdf'), 'not_letter',
  'A4a. an ordinary (NBI-style) record id is not this writer''s business');
select is((pg_temp.rec(27)).file_path, null, 'A4b. ... and it is unchanged');
select is(pg_temp.attach((pg_temp.rec(25)).id, pg_temp.eid(27), null, pg_temp.eid(27) || '/l/a5.pdf'), 'not_found',
  'A5. a record id that belongs to ANOTHER employee is not found (the folder check proves nothing otherwise)');
-- A7: an unchecked replacement (no generation supplied) must not inherit the previous scan's verification (R1-B2)
select is(pg_temp.attach((pg_temp.rec(25)).id, pg_temp.eid(25), null, pg_temp.eid(25) || '/l/a7.pdf'), 'written', 'A7a. an attach with no generation is written');
select is((pg_temp.rec(25)).file_generation, null, 'A7b. ... and the replacement scan is NOT stamped as verified (file_generation null)');
-- A8: a same-path retry on a letter an exit has ended is refused too: the trigger returns early when file_path is unchanged (R1-B3)
update public.employees set status = 'resigned' where id = pg_temp.eid(25);
select throws_ok($$ select pg_temp.attach((pg_temp.rec(25)).id, pg_temp.eid(25), null, pg_temp.eid(25) || '/l/a7.pdf') $$,
  '22023', 'resignation_letter_not_live', 'A8. DENY: a same-path attach on the letter of a guard who has exited is refused under the lock');
-- A9: a scan uploaded for the OLD filing never lands on the new one: a rehire + a same-day re-save of the same future last day mints a new filing_id on the
-- SAME record and keeps its generation, so the generation alone cannot tell them apart (R1-B1)
select pg_temp.w_ins(28, pg_temp.today() + 30, pg_temp.uid(1));
create temp table a9 as select (pg_temp.rec(28)).filing_id as f, (pg_temp.rec(28)).generation as g;
update public.employees set status = 'resigned' where id = pg_temp.eid(28);
update public.employees set status = 'on_duty' where id = pg_temp.eid(28);
select pg_temp.w_upd(28, pg_temp.today() + 30, pg_temp.uid(1));
select ok((pg_temp.rec(28)).filing_id is distinct from (select f from a9) and (pg_temp.rec(28)).generation = (select g from a9), 'A9a. fixture: the re-save made a NEW filing on the same record at the same generation');
select is(pg_temp.attach_f((pg_temp.rec(28)).id, pg_temp.eid(28), (select g from a9), pg_temp.eid(28) || '/l/a9.pdf', (select f from a9)), 'stale',
  'A9b. DENY: a scan started for the OLD filing answers stale');
select is((pg_temp.rec(28)).file_path, null, 'A9c. ... and the file columns are unchanged');
select is(pg_temp.attach_f((pg_temp.rec(28)).id, pg_temp.eid(28), (select g from a9), pg_temp.eid(28) || '/l/a9.pdf', null), 'stale',
  'A9d. DENY: an attach that carries no filing id is never a blind write');
select is(pg_temp.attach_f((pg_temp.rec(28)).id, pg_temp.eid(28), (select g from a9), pg_temp.eid(28) || '/l/a9.pdf', (pg_temp.rec(28)).filing_id), 'written',
  'A9e. ALLOW: the same attach with the CURRENT filing id is written');
select is((pg_temp.rec(28)).file_path, pg_temp.eid(28) || '/l/a9.pdf', 'A9f. ... and the scan is stored');
set local role anon;
select throws_ok($$ select public.doc201_letter_attach_file(gen_random_uuid(), gen_random_uuid(), '{}'::jsonb, null, null, gen_random_uuid()) $$, '42501', null, 'A6a. DENY: anon cannot call the attach writer');
reset role;
set local role authenticated;
select throws_ok($$ select public.doc201_letter_attach_file(gen_random_uuid(), gen_random_uuid(), '{}'::jsonb, null, null, gen_random_uuid()) $$, '42501', null, 'A6b. DENY: authenticated cannot call it either');
reset role;
select ok(has_function_privilege('service_role', 'public.doc201_letter_attach_file(uuid, uuid, jsonb, uuid, uuid, uuid)', 'EXECUTE'), 'A6c. ALLOW: service_role can call it');

select * from finish();
rollback;
