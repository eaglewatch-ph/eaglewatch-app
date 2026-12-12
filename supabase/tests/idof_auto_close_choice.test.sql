-- idof_auto_close_choice (auto-close PR 2b T5, migrations 20261122100000 + 20261122100300): the service-role RPCs, the GUC-aware informed-by
-- stamp, the new columns' authorization and the bypass guard trigger, under REAL roles. Synthetic fixtures only (.invalid addresses, fixed UUIDs).
-- The two-session races are the sql-arms spec scripts/sql-arms/20261122100000-idof-auto-close-choice.mjs; report-owned rows and the augmentation
-- definer path (the REAL approve / unapprove RPCs) are the last section here.
begin;
create extension if not exists pgtap with schema extensions;
select plan(53);

insert into auth.users (id, email, aud, role) values
  ('b5b5b5b5-0000-4000-8000-0000000000a1', 'pgtap-ic-admin@pgtap.invalid',          'authenticated', 'authenticated'),
  ('b5b5b5b5-0000-4000-8000-0000000000a2', 'pgtap-ic-admin-inactive@pgtap.invalid', 'authenticated', 'authenticated'),
  ('b5b5b5b5-0000-4000-8000-0000000000a3', 'pgtap-ic-plain@pgtap.invalid',          'authenticated', 'authenticated');
update public.profiles set roles = array['admin'], status = 'active'   where id = 'b5b5b5b5-0000-4000-8000-0000000000a1';
update public.profiles set roles = array['admin'], status = 'inactive' where id = 'b5b5b5b5-0000-4000-8000-0000000000a2';
update public.profiles set roles = array['guard'], status = 'active'   where id = 'b5b5b5b5-0000-4000-8000-0000000000a3';
insert into public.clients (id, name) values ('b5b5b5b5-0000-4000-8000-0000000000c1', 'pgTAP IdofChoice Client');
insert into public.detachments (id, name, area, city, client_id, start_date, status) values
  ('b5b5b5b5-0000-4000-8000-000000000001', 'pgTAP IC 1', 'NCR', 'Pgtap City', 'b5b5b5b5-0000-4000-8000-0000000000c1', '2025-01-01', 'operational'),
  ('b5b5b5b5-0000-4000-8000-000000000002', 'pgTAP IC 2', 'NCR', 'Pgtap City', 'b5b5b5b5-0000-4000-8000-0000000000c1', '2025-01-01', 'operational'),
  ('b5b5b5b5-0000-4000-8000-000000000003', 'pgTAP IC 3', 'NCR', 'Pgtap City', 'b5b5b5b5-0000-4000-8000-0000000000c1', '2025-01-01', 'operational');
-- A permanent line that ended 20 days ago on store 1 (a superuser insert: exempt from the guard).
insert into public.idof_entries (detachment_id, request_type, shift, post_type, start_date, end_date)
  values ('b5b5b5b5-0000-4000-8000-000000000001', 'new', 'day', 'permanent', public.detachment_today_pht() - 100, public.detachment_today_pht() - 20);

select has_function('public', 'save_idof_entry', array['text','uuid','uuid','jsonb','text','uuid','boolean'], 'save_idof_entry exists');
select has_function('public', 'delete_idof_entry', array['uuid','uuid'], 'delete_idof_entry exists');
select has_column('public', 'idof_entries', 'auto_close_when_ended', 'the answer column exists');

-- ===== EXECUTE: service_role only =====
select ok(has_function_privilege('service_role', 'public.save_idof_entry(text,uuid,uuid,jsonb,text,uuid,boolean)', 'EXECUTE')
  and not has_function_privilege('authenticated', 'public.save_idof_entry(text,uuid,uuid,jsonb,text,uuid,boolean)', 'EXECUTE')
  and not has_function_privilege('anon', 'public.save_idof_entry(text,uuid,uuid,jsonb,text,uuid,boolean)', 'EXECUTE'), 'save_idof_entry EXECUTE: service_role yes, authenticated/anon no');
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"b5b5b5b5-0000-4000-8000-0000000000a1","role":"authenticated"}', true);
select throws_ok($$ select * from public.save_idof_entry('insert', 'b5b5b5b5-0000-4000-8000-000000000001', null, '{}'::jsonb, null, null, null) $$, '42501', null, 'an ACTIVE ADMIN session cannot call save_idof_entry');
select throws_ok($$ select * from public.delete_idof_entry('b5b5b5b5-0000-4000-8000-000000000001', gen_random_uuid()) $$, '42501', null, 'an ACTIVE ADMIN session cannot call delete_idof_entry');
select set_config('request.jwt.claims', '{"sub":"b5b5b5b5-0000-4000-8000-0000000000a2","role":"authenticated"}', true);
select throws_ok($$ select * from public.save_idof_entry('insert', 'b5b5b5b5-0000-4000-8000-000000000001', null, '{}'::jsonb, null, null, null) $$, '42501', null, 'an INACTIVE admin session cannot call save_idof_entry');
select set_config('request.jwt.claims', '{"sub":"b5b5b5b5-0000-4000-8000-0000000000a3","role":"authenticated"}', true);
select throws_ok($$ select * from public.save_idof_entry('insert', 'b5b5b5b5-0000-4000-8000-000000000001', null, '{}'::jsonb, null, null, null) $$, '42501', null, 'an ordinary user cannot call save_idof_entry');
reset role;
set local role anon;
select set_config('request.jwt.claims', '{"role":"anon"}', true);
select throws_ok($$ select * from public.save_idof_entry('insert', 'b5b5b5b5-0000-4000-8000-000000000001', null, '{}'::jsonb, null, null, null) $$, '42501', null, 'anon cannot call save_idof_entry');
reset role;

-- ===== the RPC as service_role =====
create temp table ic_ids (k text primary key, v uuid);
grant all on ic_ids to service_role;
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
-- a temporary line ending in 10 days = the store's last line: the question is required
select results_eq($$ select outcome, ask from public.save_idof_entry('insert', 'b5b5b5b5-0000-4000-8000-000000000001', null,
    jsonb_build_object('request_type','new','shift','day','post_type','temporary','start_date',(public.detachment_today_pht())::text,'end_date',(public.detachment_today_pht()+10)::text),
    null, 'b5b5b5b5-0000-4000-8000-0000000000a1', null) $$,
  $$ values ('answer_required'::text, true) $$, 'eligible + no answer -> answer_required');
select is((select count(*) from public.idof_entries where detachment_id = 'b5b5b5b5-0000-4000-8000-000000000001'), 1::bigint, 'answer_required wrote NOTHING');
insert into ic_ids select 'line', s.id from public.save_idof_entry('insert', 'b5b5b5b5-0000-4000-8000-000000000001', null,
    jsonb_build_object('request_type','new','shift','day','post_type','temporary','start_date',(public.detachment_today_pht())::text,'end_date',(public.detachment_today_pht()+10)::text),
    'no', 'b5b5b5b5-0000-4000-8000-0000000000a1', null) s where s.outcome = 'saved';
select is((select count(*) from ic_ids), 1::bigint, 'with the answer "no" the line is saved');
select results_eq($$ select auto_close_when_ended, auto_close_answered_by, auto_close_answered_at is not null from public.idof_entries where id = (select v from ic_ids where k = 'line') $$,
  $$ values (false, 'b5b5b5b5-0000-4000-8000-0000000000a1'::uuid, true) $$, 'the answer and its attribution are stored');
select results_eq($$ select outcome from public.save_idof_entry('update', 'b5b5b5b5-0000-4000-8000-000000000001', (select v from ic_ids where k = 'line'), '{"remarks":"edited"}'::jsonb, null, 'b5b5b5b5-0000-4000-8000-0000000000a2', null) $$,
  $$ values ('saved'::text) $$, 'an unrelated edit of an answered line is saved with no answer supplied');
select results_eq($$ select auto_close_when_ended, auto_close_answered_by, remarks from public.idof_entries where id = (select v from ic_ids where k = 'line') $$,
  $$ values (false, 'b5b5b5b5-0000-4000-8000-0000000000a1'::uuid, 'edited') $$, 'the stored answer and its attribution are unchanged by the unrelated edit');
select results_eq($$ select outcome from public.save_idof_entry('update', 'b5b5b5b5-0000-4000-8000-000000000001', (select v from ic_ids where k = 'line'), '{}'::jsonb, 'yes', 'b5b5b5b5-0000-4000-8000-0000000000a2', null) $$,
  $$ values ('saved'::text) $$, 'changing the answer is saved');
select results_eq($$ select auto_close_when_ended, auto_close_answered_by from public.idof_entries where id = (select v from ic_ids where k = 'line') $$,
  $$ values (true, 'b5b5b5b5-0000-4000-8000-0000000000a2'::uuid) $$, 'a changed answer is re-attributed to the new actor');
select results_eq($$ select outcome from public.save_idof_entry('update', 'b5b5b5b5-0000-4000-8000-000000000001', (select v from ic_ids where k = 'line'), '{}'::jsonb, null, null, true) $$,
  $$ values ('stale'::text) $$, 'a synthetic-date expectation that no longer holds -> stale');
select results_eq($$ select outcome, ask from public.save_idof_entry('insert', 'b5b5b5b5-0000-4000-8000-000000000001', null,
    jsonb_build_object('request_type','new','shift','day','post_type','temporary','start_date',(public.detachment_today_pht())::text,'end_date',(public.detachment_today_pht()+3)::text),
    null, 'b5b5b5b5-0000-4000-8000-0000000000a1', null) $$,
  $$ values ('saved'::text, false) $$, 'a line that is not the last needs no answer');
select results_eq($$ select outcome from public.save_idof_entry('update', 'b5b5b5b5-0000-4000-8000-000000000001', (select v from ic_ids where k = 'line'), '{"post_type":"permanent","end_date":null}'::jsonb, null, null, null) $$,
  $$ values ('saved'::text) $$, 'a line turned permanent and open-ended is saved');
select results_eq($$ select auto_close_when_ended, auto_close_answered_by, auto_close_answered_at from public.idof_entries where id = (select v from ic_ids where k = 'line') $$,
  $$ values (null::boolean, null::uuid, null::timestamptz) $$, 'a stray answer is cleared (with its attribution) when the line stops being a temporary line with an end date');
select throws_ok($$ select * from public.save_idof_entry('insert', 'b5b5b5b5-0000-4000-8000-000000000001', null, '{"id":"b5b5b5b5-0000-4000-8000-0000000000ff"}'::jsonb, null, null, null) $$, '22023', null, 'a key outside the whitelist (id) is refused');
select throws_ok($$ select * from public.save_idof_entry('insert', 'b5b5b5b5-0000-4000-8000-000000000001', null, '{}'::jsonb, 'maybe', null, null) $$, '22023', null, 'an answer other than yes / no is refused');
select results_eq($$ select outcome from public.save_idof_entry('insert', 'b5b5b5b5-0000-4000-8000-0000000000ee', null, '{}'::jsonb, null, null, null) $$, $$ values ('not_found'::text) $$, 'an unknown store -> not_found');
select results_eq($$ select outcome from public.delete_idof_entry('b5b5b5b5-0000-4000-8000-000000000001', (select v from ic_ids where k = 'line')) $$, $$ values ('deleted'::text) $$, 'delete_idof_entry deletes the line');
select results_eq($$ select outcome from public.delete_idof_entry('b5b5b5b5-0000-4000-8000-000000000001', (select v from ic_ids where k = 'line')) $$, $$ values ('not_found'::text) $$, 'a second delete -> not_found');
reset role;

-- ===== accounting_informed_by: the RPC row equals what an ACTIVE ADMIN SESSION writes; the GUC is only honoured for service_role =====
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"b5b5b5b5-0000-4000-8000-0000000000a1","role":"authenticated"}', true);
select set_config('eaglewatch.idof_actor', 'b5b5b5b5-0000-4000-8000-0000000000a3', true);
insert into public.idof_entries (detachment_id, request_type, shift, post_type, start_date, accounting_informed_at, remarks)
  values ('b5b5b5b5-0000-4000-8000-000000000002', 'new', 'day', 'permanent', public.detachment_today_pht(), now(), 'session');
reset role;
select is((select accounting_informed_by from public.idof_entries where remarks = 'session'), 'b5b5b5b5-0000-4000-8000-0000000000a1'::uuid, 'a session write stamps its own uid; a session-set GUC is ignored');
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select * from public.save_idof_entry('insert', 'b5b5b5b5-0000-4000-8000-000000000002', null,
  jsonb_build_object('request_type','new','shift','day','post_type','permanent','start_date',(public.detachment_today_pht())::text,'accounting_informed_at',now()::text,'remarks','rpc'),
  null, 'b5b5b5b5-0000-4000-8000-0000000000a1', null);
select set_config('eaglewatch.idof_actor', '', true);
insert into public.idof_entries (detachment_id, request_type, shift, post_type, start_date, accounting_informed_at, remarks)
  values ('b5b5b5b5-0000-4000-8000-000000000002', 'new', 'day', 'permanent', public.detachment_today_pht(), now(), 'import');
reset role;
select is((select accounting_informed_by from public.idof_entries where remarks = 'rpc'), (select accounting_informed_by from public.idof_entries where remarks = 'session'), 'GOLDEN: the RPC row stamps accounting_informed_by exactly like the admin session write');
select is((select accounting_informed_by from public.idof_entries where remarks = 'import'), null::uuid, 'an import-style service write without the GUC leaves it NULL');

-- ===== the bypass guard (20261122100300): session roles only =====
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"b5b5b5b5-0000-4000-8000-0000000000a1","role":"authenticated"}', true);
select throws_ok($$ insert into public.idof_entries (detachment_id, request_type, shift, post_type, start_date, end_date) values ('b5b5b5b5-0000-4000-8000-000000000001', 'new', 'day', 'temporary', public.detachment_today_pht(), public.detachment_today_pht() + 30) $$, '23514', null, 'GUARD: a session INSERT of a qualifying unanswered line is refused');
select throws_ok($$ insert into public.idof_entries (detachment_id, request_type, shift, post_type, start_date, end_date, auto_close_when_ended) values ('b5b5b5b5-0000-4000-8000-000000000001', 'new', 'day', 'temporary', public.detachment_today_pht(), public.detachment_today_pht() + 30, true) $$, '23514', null, 'GUARD: a session cannot set the answer column directly, even with an answer');
select lives_ok($$ insert into public.idof_entries (detachment_id, request_type, shift, post_type, start_date) values ('b5b5b5b5-0000-4000-8000-000000000001', 'new', 'day', 'permanent', public.detachment_today_pht()) $$, 'GUARD: an unrelated session insert (permanent, open-ended) is allowed');
reset role;
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select lives_ok($$ insert into public.idof_entries (detachment_id, request_type, shift, post_type, start_date, end_date, remarks) values ('b5b5b5b5-0000-4000-8000-000000000003', 'new', 'day', 'temporary', public.detachment_today_pht(), public.detachment_today_pht() + 40, 'legacy') $$, 'GUARD: service_role may write a qualifying unanswered line (imports)');
reset role;
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"b5b5b5b5-0000-4000-8000-0000000000a1","role":"authenticated"}', true);
select lives_ok($$ update public.idof_entries set flag_missing_data_reason = 'x' where remarks = 'legacy' $$, 'GUARD: an unrelated session update (flag) of a legacy unanswered last line is allowed');
select throws_ok($$ update public.idof_entries set auto_close_when_ended = false where remarks = 'legacy' $$, '23514', null, 'GUARD: a session UPDATE of the answer column is refused');
select throws_ok($$ update public.idof_entries set end_date = public.detachment_today_pht() + 41 where remarks = 'legacy' $$, '23514', null, 'GUARD: a session edit that keeps a qualifying line unanswered is refused');
-- ===== new-column authorization =====
select set_config('request.jwt.claims', '{"sub":"b5b5b5b5-0000-4000-8000-0000000000a2","role":"authenticated"}', true);
select throws_ok($$ insert into public.idof_entries (detachment_id, request_type, shift, post_type, start_date) values ('b5b5b5b5-0000-4000-8000-000000000001', 'new', 'day', 'permanent', public.detachment_today_pht()) $$, '42501', null, 'an INACTIVE admin cannot insert');
update public.idof_entries set remarks = 'inactive-edit';
reset role;
select is((select count(*) from public.idof_entries where remarks = 'inactive-edit'), 0::bigint, 'an INACTIVE admin updates no row (RLS)');
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"b5b5b5b5-0000-4000-8000-0000000000a3","role":"authenticated"}', true);
select throws_ok($$ insert into public.idof_entries (detachment_id, request_type, shift, post_type, start_date) values ('b5b5b5b5-0000-4000-8000-000000000001', 'new', 'day', 'permanent', public.detachment_today_pht()) $$, '42501', null, 'an ordinary user cannot insert');
reset role;
set local role anon;
select set_config('request.jwt.claims', '{"role":"anon"}', true);
select throws_ok($$ select auto_close_when_ended from public.idof_entries $$, '42501', null, 'anon cannot read the new column');
reset role;

-- ===== report-owned rows and the augmentation definer path (the REAL definer RPCs, service_role only) =====
insert into public.detachments (id, name, area, city, client_id, start_date, status) values
  ('b5b5b5b5-0000-4000-8000-000000000004', 'pgTAP IC 4', 'NCR', 'Pgtap City', 'b5b5b5b5-0000-4000-8000-0000000000c1', '2025-01-01', 'operational');
insert into public.augmentation_reports (id, submitted_by, detachment_id, report_date, shift, reason, report_kind, guards_count, end_date) values
  ('b5b5b5b5-0000-4000-8000-0000000000d1', 'b5b5b5b5-0000-4000-8000-0000000000a1', 'b5b5b5b5-0000-4000-8000-000000000004', public.detachment_today_pht(), 'day',
   'pgTAP augmentation', 'temporary_reduction', 1, public.detachment_today_pht() + 10);
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select lives_ok($$ select public.approve_augmentation_report('b5b5b5b5-0000-4000-8000-0000000000d1', 'b5b5b5b5-0000-4000-8000-0000000000a1') $$,
  'DEFINER: approve_augmentation_report writes a qualifying temporary line (the store''s last, no answer) past the guard trigger (it runs as the owner, exempt by current_user)');
select results_eq($$ select post_type, auto_close_when_ended is null, augmentation_report_id from public.idof_entries where detachment_id = 'b5b5b5b5-0000-4000-8000-000000000004' $$,
  $$ values ('temporary'::text, true, 'b5b5b5b5-0000-4000-8000-0000000000d1'::uuid) $$, 'DEFINER: the approved line is temporary, unanswered (today''s behaviour: the store closes) and carries the report link');
select results_eq($$ select outcome, store_status from public.save_idof_entry('update', 'b5b5b5b5-0000-4000-8000-000000000004',
    (select id from public.idof_entries where detachment_id = 'b5b5b5b5-0000-4000-8000-000000000004'), '{"remarks":"edited"}'::jsonb, null, 'b5b5b5b5-0000-4000-8000-0000000000a1', null) $$,
  $$ values ('report_owned'::text, 'operational'::text) $$, 'a report-owned line is refused by save_idof_entry (report_owned), whatever the answer rules say');
select results_eq($$ select outcome from public.save_idof_entry('update', 'b5b5b5b5-0000-4000-8000-000000000004',
    (select id from public.idof_entries where detachment_id = 'b5b5b5b5-0000-4000-8000-000000000004'), '{}'::jsonb, 'no', 'b5b5b5b5-0000-4000-8000-0000000000a1', null) $$,
  $$ values ('report_owned'::text) $$, 'a report-owned line cannot be given an answer through the RPC either');
select results_eq($$ select outcome from public.delete_idof_entry('b5b5b5b5-0000-4000-8000-000000000004',
    (select id from public.idof_entries where detachment_id = 'b5b5b5b5-0000-4000-8000-000000000004')) $$,
  $$ values ('report_owned'::text) $$, 'a report-owned line is refused by delete_idof_entry (report_owned)');
reset role;
select results_eq($$ select remarks like 'Augmentation report%', auto_close_when_ended is null, auto_close_answered_by is null from public.idof_entries where detachment_id = 'b5b5b5b5-0000-4000-8000-000000000004' $$,
  $$ values (true, true, true) $$, 'the refused calls changed nothing on the report-owned line');
select is((select count(*) from public.idof_entries where detachment_id = 'b5b5b5b5-0000-4000-8000-000000000004'), 1::bigint, 'the refused delete left the report-owned line in place');
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select results_eq($$ select outcome, ask from public.save_idof_entry('insert', 'b5b5b5b5-0000-4000-8000-000000000004', null,
    jsonb_build_object('request_type','new','shift','day','post_type','temporary','start_date',(public.detachment_today_pht())::text,'end_date',(public.detachment_today_pht()+20)::text),
    null, 'b5b5b5b5-0000-4000-8000-0000000000a1', null) $$,
  $$ values ('answer_required'::text, true) $$, 'a report-owned line does not hide the question: a NEW line ending after it is the last and needs an answer');
select results_eq($$ select outcome, ask from public.save_idof_entry('insert', 'b5b5b5b5-0000-4000-8000-000000000004', null,
    jsonb_build_object('request_type','new','shift','day','post_type','temporary','start_date',(public.detachment_today_pht())::text,'end_date',(public.detachment_today_pht()+5)::text),
    null, 'b5b5b5b5-0000-4000-8000-0000000000a1', null) $$,
  $$ values ('saved'::text, false) $$, 'a new line ending BEFORE the report-owned one is not the last: saved with no answer');
select lives_ok($$ select public.set_augmentation_report_end_date('b5b5b5b5-0000-4000-8000-0000000000d1', public.detachment_today_pht() + 12, 'b5b5b5b5-0000-4000-8000-0000000000a1') $$,
  'DEFINER: set_augmentation_report_end_date moves the ledger line''s end date past the guard trigger');
select lives_ok($$ select public.unapprove_augmentation_report('b5b5b5b5-0000-4000-8000-0000000000d1', 'b5b5b5b5-0000-4000-8000-0000000000a1', 'pgTAP') $$,
  'DEFINER: unapprove_augmentation_report deletes the report-owned line');
reset role;
select is((select count(*) from public.idof_entries where augmentation_report_id = 'b5b5b5b5-0000-4000-8000-0000000000d1'), 0::bigint, 'the unapproved report no longer owns a line');
select is((select count(*) from public.idof_entries where detachment_id = 'b5b5b5b5-0000-4000-8000-000000000004' and remarks is null and auto_close_when_ended is null), 1::bigint, 'only the line saved above (no answer needed) is left on the store');

select * from finish();
rollback;
