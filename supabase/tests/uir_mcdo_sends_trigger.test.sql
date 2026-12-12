-- Proof for guard_uirs_mcdo_send_sync(), the trigger that keeps one uir_mcdo_sends row per McDo UIR (plan Task 2, State rules).
-- Real updates run as an authenticated SA (`set local role` + request.jwt.claims). Synthetic fixtures only; everything rolls back.
-- Run by `supabase test db`.
--
-- Chain group format (documented here because Task 5 reads it): '<detachment_id>|<risk_category>|<incident_type>', set only
-- when mcdo_type_mappings has an ACTIVE ONGOING row for (risk_category, incident_type) and the UIR has a detachment.
begin;
create extension if not exists pgtap with schema extensions;
select plan(54);

-- ---- fixtures -------------------------------------------------------------------------------------------------------------
insert into auth.users (id, email, aud, role) values
  ('a0000000-0000-4000-8000-000000000002', 'pgtap-mcdo-sa@pgtap.invalid',        'authenticated', 'authenticated'),
  ('a0000000-0000-4000-8000-000000000004', 'pgtap-mcdo-guard-sub@pgtap.invalid', 'authenticated', 'authenticated');
update public.profiles set roles = array['sa'],    status = 'active' where id = 'a0000000-0000-4000-8000-000000000002';
update public.profiles set roles = array['guard'], status = 'active' where id = 'a0000000-0000-4000-8000-000000000004';

insert into public.clients (id, name) values
  ('c0000000-0000-4000-8000-000000000001', 'McDonalds'),
  ('c0000000-0000-4000-8000-000000000002', 'pgTAP Other Client');
insert into public.detachments (id, name, area, city, client_id, start_date) values
  ('d0000000-0000-4000-8000-000000000001', 'pgTAP McDo D1',  'NCR', 'Pgtap City', 'c0000000-0000-4000-8000-000000000001', '2025-01-01'),
  ('d0000000-0000-4000-8000-000000000002', 'pgTAP Other D2', 'NCR', 'Pgtap City', 'c0000000-0000-4000-8000-000000000002', '2025-01-01'),
  ('d0000000-0000-4000-8000-000000000003', 'pgTAP McDo D3',  'NCR', 'Pgtap City', 'c0000000-0000-4000-8000-000000000001', '2025-01-01');
insert into public.stores (id, name, area, client_id, detachment_id)
  values ('50000000-0000-4000-8000-000000000001', 'pgTAP McDo S1', 'NCR', 'c0000000-0000-4000-8000-000000000001', 'd0000000-0000-4000-8000-000000000001');
insert into public.employees (id, employee_type, user_id) values
  ('e0000000-0000-4000-8000-000000000001', 'sa',    'a0000000-0000-4000-8000-000000000002'),
  ('e0000000-0000-4000-8000-000000000002', 'guard', 'a0000000-0000-4000-8000-000000000004');
insert into public.sa_store_assignments (sa_id, store_id) values ('e0000000-0000-4000-8000-000000000001', '50000000-0000-4000-8000-000000000001');

update public.mcdo_form_settings set mcdo_client_id = 'c0000000-0000-4000-8000-000000000001', new_enabled_at = null;
-- The migration seeds the real mapping; these cases need their own two rows.
delete from public.mcdo_type_mappings;
insert into public.mcdo_type_mappings (our_colour, our_type, mcdo_type, ongoing, active) values
  ('red',  'CCTV',  'CCTV', true,  true),
  ('blue', 'Theft', 'Theft', false, true);

-- UIRs. In SA scope (store S1, detachment D1): U1..U9. U10 sits in the other client's detachment (D2).
insert into public.guard_uirs (id, guard_id, submitted_by, store_id, detachment_id, review_status, incident_date, incident_type, risk_category, what_text, actions_taken, created_at)
select ('b0000000-0000-4000-8000-0000000000' || lpad(n::text, 2, '0'))::uuid, 'e0000000-0000-4000-8000-000000000002', 'a0000000-0000-4000-8000-000000000004',
       '50000000-0000-4000-8000-000000000001', 'd0000000-0000-4000-8000-000000000001', 'pending', '2026-11-01 02:00+00', 'Theft', 'blue', 'synthetic ' || n, 'none', '2026-11-02 03:00+00'
  from generate_series(1, 9) n;
insert into public.guard_uirs (id, guard_id, submitted_by, detachment_id, review_status, incident_date, incident_type, risk_category, what_text)
values ('b0000000-0000-4000-8000-000000000010', 'e0000000-0000-4000-8000-000000000002', 'a0000000-0000-4000-8000-000000000004',
        'd0000000-0000-4000-8000-000000000002', 'pending', '2026-11-01 02:00+00', 'Theft', 'blue', 'other client');

select is((select count(*)::int from public.uir_mcdo_sends), 0, 'inserting pending McDo UIRs creates no send row');

-- ---- approval entry (as the SA) --------------------------------------------------------------------------------------------
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"a0000000-0000-4000-8000-000000000002","role":"authenticated"}', true);
update public.guard_uirs set review_status = 'approved' where id = 'b0000000-0000-4000-8000-000000000001';
update public.guard_uirs set review_status = 'approved' where id = 'b0000000-0000-4000-8000-000000000002';
reset role;

select is((select state from public.uir_mcdo_sends where uir_id = 'b0000000-0000-4000-8000-000000000001'), 'received', 'approving a McDo UIR creates a received row');
select ok((select ready_at = now() + interval '60 seconds' from public.uir_mcdo_sends where uir_id = 'b0000000-0000-4000-8000-000000000001'), 'ready_at is approval + 60 s');
select is((select approved_by from public.uir_mcdo_sends where uir_id = 'b0000000-0000-4000-8000-000000000001'), 'a0000000-0000-4000-8000-000000000002'::uuid, 'approved_by is the SA (auth.uid())');
select is((select lane from public.uir_mcdo_sends where uir_id = 'b0000000-0000-4000-8000-000000000001'), 'backlog', 'approved before new_enabled_at (null) -> backlog lane');
select is((select incident_day::text || '/' || (filed_at = '2026-11-02 03:00+00')::text from public.uir_mcdo_sends where uir_id = 'b0000000-0000-4000-8000-000000000001'),
          '2026-11-01/true', 'incident_day is the PHT day (02:00 UTC = 10:00 PHT), filed_at is created_at');

-- D19: 17:30 UTC on Mar 4 is 01:30 PHT on Mar 5.
update public.guard_uirs set incident_date = '2026-03-04 17:30+00' where id = 'b0000000-0000-4000-8000-000000000002';
select is((select incident_day::text from public.uir_mcdo_sends where uir_id = 'b0000000-0000-4000-8000-000000000002'), '2026-03-05', 'incident_day rolls to the next PHT day after 16:00 UTC');

-- re-approval after reject resets ready_at
update public.guard_uirs set review_status = 'rejected' where id = 'b0000000-0000-4000-8000-000000000001';
select is((select state from public.uir_mcdo_sends where uir_id = 'b0000000-0000-4000-8000-000000000001'), 'not_eligible', 'reject -> not_eligible');
update public.uir_mcdo_sends set ready_at = '2020-01-01' where uir_id = 'b0000000-0000-4000-8000-000000000001';
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"a0000000-0000-4000-8000-000000000002","role":"authenticated"}', true);
update public.guard_uirs set review_status = 'approved' where id = 'b0000000-0000-4000-8000-000000000001';
reset role;
select is((select state || '/' || (ready_at = now() + interval '60 seconds')::text from public.uir_mcdo_sends where uir_id = 'b0000000-0000-4000-8000-000000000001'),
          'received/true', 're-approval after reject -> received with ready_at reset');

-- non-McDo
update public.guard_uirs set review_status = 'approved' where id = 'b0000000-0000-4000-8000-000000000010';
select is((select count(*)::int from public.uir_mcdo_sends where uir_id = 'b0000000-0000-4000-8000-000000000010'), 0, 'approving a non-McDo UIR creates no row');

-- ---- unlocked edits ---------------------------------------------------------------------------------------------------------
update public.uir_mcdo_sends set state = 'queued', prepared_input_rev = input_rev, hold_reasons = '{no_store_link}', ai_tidy = 'applied'
 where uir_id = 'b0000000-0000-4000-8000-000000000001';
create temp table rev0 as select input_rev from public.uir_mcdo_sends where uir_id = 'b0000000-0000-4000-8000-000000000001';

set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"a0000000-0000-4000-8000-000000000002","role":"authenticated"}', true);
update public.guard_uirs set actions_taken = 'changed actions' where id = 'b0000000-0000-4000-8000-000000000001';
reset role;
select is((select state || '/' || (input_rev = (select input_rev from rev0))::text from public.uir_mcdo_sends where uir_id = 'b0000000-0000-4000-8000-000000000001'),
          'queued/true', 'an actions_taken edit changes nothing');

set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"a0000000-0000-4000-8000-000000000002","role":"authenticated"}', true);
update public.guard_uirs set what_text = 'edited narrative' where id = 'b0000000-0000-4000-8000-000000000001';
reset role;
select is((select state || '/' || (input_rev = (select input_rev from rev0) + 1)::text || '/' || coalesce(prepared_input_rev::text, 'null') || '/' || hold_reasons::text || '/' || coalesce(ai_tidy, 'null')
             from public.uir_mcdo_sends where uir_id = 'b0000000-0000-4000-8000-000000000001'),
          'received/true/null/{}/null', 'a what_text edit on a queued row -> received, input_rev + 1, hold/AI fields cleared');

-- ---- eligibility changes via client resync ------------------------------------------------------------------------------------
-- U10 (other client) moves into McDo's detachment D3: the client_id trigger resyncs it and a row appears.
update public.guard_uirs set detachment_id = 'd0000000-0000-4000-8000-000000000003' where id = 'b0000000-0000-4000-8000-000000000010';
select is((select state from public.uir_mcdo_sends where uir_id = 'b0000000-0000-4000-8000-000000000010'), 'received', 'client resync into McDo -> a row appears');
update public.guard_uirs set detachment_id = 'd0000000-0000-4000-8000-000000000002' where id = 'b0000000-0000-4000-8000-000000000010';
select is((select state from public.uir_mcdo_sends where uir_id = 'b0000000-0000-4000-8000-000000000010'), 'not_eligible', 'client moved out of McDo while unlocked -> not_eligible');

-- soft delete / restore of an unlocked row
update public.guard_uirs set deleted_at = now() where id = 'b0000000-0000-4000-8000-000000000002';
select is((select state from public.uir_mcdo_sends where uir_id = 'b0000000-0000-4000-8000-000000000002'), 'not_eligible', 'soft delete -> not_eligible');
update public.guard_uirs set deleted_at = null where id = 'b0000000-0000-4000-8000-000000000002';
select is((select state from public.uir_mcdo_sends where uir_id = 'b0000000-0000-4000-8000-000000000002'), 'received', 'restore -> received again');

-- ---- chain groups ---------------------------------------------------------------------------------------------------------------
update public.guard_uirs set incident_type = 'CCTV', risk_category = 'red' where id = 'b0000000-0000-4000-8000-000000000003';
update public.guard_uirs set review_status = 'approved' where id = 'b0000000-0000-4000-8000-000000000003';
select is((select chain_group from public.uir_mcdo_sends where uir_id = 'b0000000-0000-4000-8000-000000000003'),
          'd0000000-0000-4000-8000-000000000001|red|CCTV', 'an ongoing-type UIR gets chain_group detachment|colour|type');
select is((select chain_group from public.uir_mcdo_sends where uir_id = 'b0000000-0000-4000-8000-000000000001'), null, 'a non-ongoing type has no chain group');
create temp table gen0 as select generation from public.mcdo_chain_dirty where chain_group = 'd0000000-0000-4000-8000-000000000001|red|CCTV';
select ok((select count(*) = 1 from gen0), 'approval of an ongoing UIR dirties its chain group');

-- incident-date change -> received and the group generation moves
update public.uir_mcdo_sends set state = 'queued' where uir_id = 'b0000000-0000-4000-8000-000000000003';
update public.guard_uirs set incident_date = '2026-10-20 02:00+00' where id = 'b0000000-0000-4000-8000-000000000003';
select is((select state from public.uir_mcdo_sends where uir_id = 'b0000000-0000-4000-8000-000000000003'), 'received', 'incident-date change on a queued row -> received');
select ok((select generation > (select generation from gen0) from public.mcdo_chain_dirty where chain_group = 'd0000000-0000-4000-8000-000000000001|red|CCTV'),
          'incident-date change bumps the chain generation');

-- moving detachment bumps BOTH groups
create temp table gen1 as select generation from public.mcdo_chain_dirty where chain_group = 'd0000000-0000-4000-8000-000000000001|red|CCTV';
update public.guard_uirs set detachment_id = 'd0000000-0000-4000-8000-000000000003', store_id = null where id = 'b0000000-0000-4000-8000-000000000003';
select ok((select generation > (select generation from gen1) from public.mcdo_chain_dirty where chain_group = 'd0000000-0000-4000-8000-000000000001|red|CCTV'),
          'the OLD chain group generation moved');
select ok((select count(*) = 1 from public.mcdo_chain_dirty where chain_group = 'd0000000-0000-4000-8000-000000000003|red|CCTV'),
          'the NEW chain group was dirtied');

-- ---- locked states ----------------------------------------------------------------------------------------------------------------
-- U4 sent, U5 skipped_duplicate, U6 uncertain, U7 sending with a dispatching attempt.
update public.guard_uirs set review_status = 'approved' where id in
  ('b0000000-0000-4000-8000-000000000004', 'b0000000-0000-4000-8000-000000000005', 'b0000000-0000-4000-8000-000000000006', 'b0000000-0000-4000-8000-000000000007');
update public.uir_mcdo_sends set state = 'sent', response_id = '101', sent_at = now() where uir_id = 'b0000000-0000-4000-8000-000000000004';
update public.uir_mcdo_sends set state = 'skipped_duplicate', duplicate_response_id = '102' where uir_id = 'b0000000-0000-4000-8000-000000000005';
update public.uir_mcdo_sends set state = 'uncertain' where uir_id = 'b0000000-0000-4000-8000-000000000006';
update public.uir_mcdo_sends set state = 'sending', claim_id = gen_random_uuid(), claimed_at = now() where uir_id = 'b0000000-0000-4000-8000-000000000007';
insert into public.uir_mcdo_attempts (uir_id, target, claim_id, payload, payload_hash, definition_hash, phase)
  select uir_id, 'mcdo', claim_id, '{}'::jsonb, 'h', 'd', 'dispatching' from public.uir_mcdo_sends where uir_id = 'b0000000-0000-4000-8000-000000000007';
create temp table lockedrev as select uir_id, input_rev from public.uir_mcdo_sends where uir_id in
  ('b0000000-0000-4000-8000-000000000004', 'b0000000-0000-4000-8000-000000000005', 'b0000000-0000-4000-8000-000000000006', 'b0000000-0000-4000-8000-000000000007');

set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"a0000000-0000-4000-8000-000000000002","role":"authenticated"}', true);
update public.guard_uirs set what_text = 'edited after send' where id in
  ('b0000000-0000-4000-8000-000000000004', 'b0000000-0000-4000-8000-000000000005', 'b0000000-0000-4000-8000-000000000006', 'b0000000-0000-4000-8000-000000000007');
reset role;
select is((select string_agg(state || ':' || edited_after_send::text || ':' || (s.input_rev = l.input_rev)::text, ',' order by s.uir_id)
             from public.uir_mcdo_sends s join lockedrev l using (uir_id)),
          'sent:true:true,skipped_duplicate:true:true,uncertain:true:true,sending:true:true',
          'locked rows: an edit sets edited_after_send, keeps state and input_rev');

set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"a0000000-0000-4000-8000-000000000002","role":"authenticated"}', true);
update public.guard_uirs set review_status = 'rejected' where id in
  ('b0000000-0000-4000-8000-000000000004', 'b0000000-0000-4000-8000-000000000005', 'b0000000-0000-4000-8000-000000000006', 'b0000000-0000-4000-8000-000000000007');
reset role;
select is((select string_agg(state || ':' || ineligible_after_send::text, ',' order by s.uir_id) from public.uir_mcdo_sends s join lockedrev l using (uir_id)),
          'sent:true,skipped_duplicate:true,uncertain:true,sending:true', 'locked rows: reject sets ineligible_after_send, keeps state');

update public.guard_uirs set review_status = 'approved', deleted_at = now() where id in (select uir_id from lockedrev);
select is((select string_agg(state || ':' || ineligible_after_send::text, ',' order by s.uir_id) from public.uir_mcdo_sends s join lockedrev l using (uir_id)),
          'sent:true,skipped_duplicate:true,uncertain:true,sending:true', 'locked rows: soft delete keeps state, still ineligible');
update public.uir_mcdo_sends set ready_at = '2020-01-01' where uir_id in (select uir_id from lockedrev);
update public.guard_uirs set deleted_at = null where id in (select uir_id from lockedrev);
select is((select string_agg(state || ':' || ineligible_after_send::text || ':' || (ready_at = '2020-01-01')::text, ',' order by s.uir_id)
             from public.uir_mcdo_sends s join lockedrev l using (uir_id)),
          'sent:false:true,skipped_duplicate:false:true,uncertain:false:true,sending:false:true',
          'locked rows: restore / re-approval keeps state, clears ineligible_after_send, never re-arms ready_at');

-- a locked row never moves to not_eligible when its client changes
update public.guard_uirs set detachment_id = 'd0000000-0000-4000-8000-000000000002', store_id = null where id = 'b0000000-0000-4000-8000-000000000004';
select is((select state || ':' || ineligible_after_send::text from public.uir_mcdo_sends where uir_id = 'b0000000-0000-4000-8000-000000000004'),
          'sent:true', 'locked row moved out of McDo stays sent, flagged ineligible_after_send');

-- ---- AI apply exception -------------------------------------------------------------------------------------------------------------
update public.guard_uirs set review_status = 'approved' where id = 'b0000000-0000-4000-8000-000000000008';
update public.uir_mcdo_sends set state = 'awaiting_ai', ai_tidy = 'pending', ai_op_id = '0a000000-0000-4000-8000-000000000001' where uir_id = 'b0000000-0000-4000-8000-000000000008';
create temp table airev as select input_rev from public.uir_mcdo_sends where uir_id = 'b0000000-0000-4000-8000-000000000008';
select set_config('app.mcdo_presend_op', '0a000000-0000-4000-8000-000000000001', true);
update public.guard_uirs set what_text = 'AI tidied text' where id = 'b0000000-0000-4000-8000-000000000008';
select is((select state || '/' || (input_rev = (select input_rev from airev) + 1)::text || '/' || coalesce(ai_tidy, 'null') from public.uir_mcdo_sends where uir_id = 'b0000000-0000-4000-8000-000000000008'),
          'awaiting_ai/true/pending', 'the AI apply exception bumps input_rev but keeps the row where it is');
select set_config('app.mcdo_presend_op', '', true);
update public.guard_uirs set what_text = 'a human edit' where id = 'b0000000-0000-4000-8000-000000000008';
select is((select state || '/' || coalesce(ai_tidy, 'null') from public.uir_mcdo_sends where uir_id = 'b0000000-0000-4000-8000-000000000008'),
          'received/null', 'without the AI op, the same kind of edit resets the row');

-- ---- review round 1: guard_id is a SENT field, a NULL client is not eligible -----------------------------------------------------------
insert into public.employees (id, employee_type) values ('e0000000-0000-4000-8000-000000000003', 'guard');
update public.uir_mcdo_sends set edited_after_send = false where uir_id = 'b0000000-0000-4000-8000-000000000004';
update public.guard_uirs set guard_id = 'e0000000-0000-4000-8000-000000000003' where id = 'b0000000-0000-4000-8000-000000000004';
select is((select edited_after_send from public.uir_mcdo_sends where uir_id = 'b0000000-0000-4000-8000-000000000004'), true,
          'a guard_id change on a locked row sets edited_after_send (REPORTED BY is built from guard_id)');
update public.uir_mcdo_sends set state = 'queued' where uir_id = 'b0000000-0000-4000-8000-000000000002';
create temp table guardrev as select input_rev from public.uir_mcdo_sends where uir_id = 'b0000000-0000-4000-8000-000000000002';
update public.guard_uirs set guard_id = 'e0000000-0000-4000-8000-000000000003' where id = 'b0000000-0000-4000-8000-000000000002';
select is((select state || '/' || (input_rev = (select input_rev from guardrev) + 1)::text from public.uir_mcdo_sends where uir_id = 'b0000000-0000-4000-8000-000000000002'),
          'received/true', 'a guard_id change on a queued row -> received, input_rev + 1');
alter table public.guard_uirs disable trigger trg_guard_uirs_client_id;
update public.guard_uirs set client_id = null where id = 'b0000000-0000-4000-8000-000000000002';
alter table public.guard_uirs enable trigger trg_guard_uirs_client_id;
select is((select (g.client_id is null)::text || '/' || s.state from public.guard_uirs g join public.uir_mcdo_sends s on s.uir_id = g.id where g.id = 'b0000000-0000-4000-8000-000000000002'),
          'true/not_eligible', 'a NULL client_id is not eligible (never left in received)');

-- ---- failure isolation ---------------------------------------------------------------------------------------------------------------
-- U9 has no row yet. Make every write to the send table fail, then approve as the SA: the approval must still commit.
alter table public.uir_mcdo_sends add constraint pgtap_force_fail check (false) not valid;
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"a0000000-0000-4000-8000-000000000002","role":"authenticated"}', true);
update public.guard_uirs set review_status = 'approved' where id = 'b0000000-0000-4000-8000-000000000009';
reset role;
alter table public.uir_mcdo_sends drop constraint pgtap_force_fail;
select is((select review_status from public.guard_uirs where id = 'b0000000-0000-4000-8000-000000000009'), 'approved', 'a failing trigger body does not fail the approval');
select is((select count(*)::int from public.mcdo_trigger_errors where uir_id = 'b0000000-0000-4000-8000-000000000009' and sqlstate = '23514'), 1,
          'the failure was recorded in mcdo_trigger_errors');
select is((select count(*)::int from public.uir_mcdo_sends where uir_id = 'b0000000-0000-4000-8000-000000000009'), 0, 'and no half-written send row remains');

-- ---- roving stores (20261228100200): the chain key, the pick RPC and a site moving between posts ------------------------------------------------------
-- X and Y are roving posts (list X = {m1, m2}, list Y = {m3}); D1 stays a plain post. All reports use the ongoing mapped type red / CCTV.
insert into auth.users (id, email, aud, role) values ('a0000000-0000-4000-8000-000000000005', 'pgtap-mcdo-admin-move@pgtap.invalid', 'authenticated', 'authenticated');
update public.profiles set roles = array['admin'], status = 'active' where id = 'a0000000-0000-4000-8000-000000000005';
insert into public.detachments (id, name, area, city, client_id, start_date) values
  ('d0000000-0000-4000-8000-000000000011', 'pgTAP McDo Roving X', 'NCR', 'Pgtap City', 'c0000000-0000-4000-8000-000000000001', '2025-01-01'),
  ('d0000000-0000-4000-8000-000000000012', 'pgTAP McDo Roving Y', 'NCR', 'Pgtap City', 'c0000000-0000-4000-8000-000000000001', '2025-01-01');
insert into public.mcdo_stores (id, store_code, store_name) values
  ('59000000-0000-4000-8000-000000000001', 'RT001', 'pgTAP Roving Trigger 1'),
  ('59000000-0000-4000-8000-000000000002', 'RT002', 'pgTAP Roving Trigger 2'),
  ('59000000-0000-4000-8000-000000000003', 'RT003', 'pgTAP Roving Trigger 3');
insert into public.mcdo_detachment_recon (detachment_id, classification) values
  ('d0000000-0000-4000-8000-000000000011', 'roving'), ('d0000000-0000-4000-8000-000000000012', 'roving');
insert into public.mcdo_roving_stores (detachment_id, mcdo_store_id) values
  ('d0000000-0000-4000-8000-000000000011', '59000000-0000-4000-8000-000000000001'),
  ('d0000000-0000-4000-8000-000000000011', '59000000-0000-4000-8000-000000000002'),
  ('d0000000-0000-4000-8000-000000000012', '59000000-0000-4000-8000-000000000003');
insert into public.stores (id, name, area, client_id, detachment_id) values
  ('50000000-0000-4000-8000-000000000011', 'pgTAP Roving Site 1', 'NCR', 'c0000000-0000-4000-8000-000000000001', 'd0000000-0000-4000-8000-000000000011'),
  ('50000000-0000-4000-8000-000000000012', 'pgTAP Roving Site 2 (no reports)', 'NCR', 'c0000000-0000-4000-8000-000000000001', 'd0000000-0000-4000-8000-000000000011');
create function pg_temp.rid(n int) returns uuid language sql as $$ select ('b0000000-0000-4000-8000-000000000' || lpad(n::text, 3, '0'))::uuid $$;
create function pg_temp.rmk(n int, p_det text, p_store text default null, p_pick text default null) returns uuid language plpgsql as $$
declare v uuid := pg_temp.rid(n);
begin
  insert into public.guard_uirs (id, guard_id, submitted_by, store_id, detachment_id, review_status, incident_date, incident_type, risk_category, what_text, mcdo_store_id)
  values (v, 'e0000000-0000-4000-8000-000000000002', 'a0000000-0000-4000-8000-000000000004', p_store::uuid, p_det::uuid, 'approved', '2026-11-01 02:00+00', 'CCTV', 'red',
          'synthetic roving ' || n, p_pick::uuid);
  return v;
end $$;
create function pg_temp.grp(n int) returns text language sql as $$ select chain_group from public.uir_mcdo_sends where uir_id = pg_temp.rid(n) $$;

-- (a) REGRESSION GUARD: a linked, non-roving post's report keeps today's key '<post>|<colour>|<type>', with or without a forged pick
alter table public.guard_uirs disable trigger trg_guard_uirs_mcdo_pick_insert;   -- store a pick the insert guard would drop, to prove the key ignores it
select pg_temp.rmk(101, 'd0000000-0000-4000-8000-000000000001', null, '59000000-0000-4000-8000-000000000001');
alter table public.guard_uirs enable trigger trg_guard_uirs_mcdo_pick_insert;
select pg_temp.rmk(102, 'd0000000-0000-4000-8000-000000000001');
select is(pg_temp.grp(101), 'd0000000-0000-4000-8000-000000000001|red|CCTV',
  'regression: a non-roving post''s report with a forged pick keeps the chain key <post>|red|CCTV (failure caught: every linked post''s repeat chain re-keyed)');
select is(pg_temp.grp(102), pg_temp.grp(101), 'regression: the same key with no pick at all');

-- (b) a roving post with a listed pick: the key is the store; two stores of one post never share a chain
select pg_temp.rmk(103, 'd0000000-0000-4000-8000-000000000011', null, '59000000-0000-4000-8000-000000000001');
select pg_temp.rmk(104, 'd0000000-0000-4000-8000-000000000011', null, '59000000-0000-4000-8000-000000000002');
select pg_temp.rmk(105, 'd0000000-0000-4000-8000-000000000011');
select is(pg_temp.grp(103), 'store:59000000-0000-4000-8000-000000000001|red|CCTV', 'roving + listed pick: the chain key names the store');
select isnt(pg_temp.grp(103), pg_temp.grp(104), 'two picks for different stores of one roving post land in different chains (failure caught: store B''s report counted as a repeat of store A''s case)');
select is(pg_temp.grp(105), 'd0000000-0000-4000-8000-000000000011|red|CCTV', 'a roving post''s report with no pick keeps the post key (no effective pick)');

-- (c) the pick RPC on a held report: re-decided, and both the old and the new chain are marked dirty
update public.uir_mcdo_sends set state = 'held', hold_reasons = '{no_roving_pick}' where uir_id = pg_temp.rid(103);
delete from public.mcdo_chain_dirty where chain_group like '%|red|CCTV';
select set_config('pgtap.rev103', (select input_rev::text from public.uir_mcdo_sends where uir_id = pg_temp.rid(103)), true);
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select is(public.mcdo_set_uir_store(pg_temp.rid(103), '59000000-0000-4000-8000-000000000001', '59000000-0000-4000-8000-000000000002', 'a0000000-0000-4000-8000-000000000005'), 'ok', 'pick RPC on a held report: ok');
reset role;
select is((select state || '/' || (input_rev = current_setting('pgtap.rev103')::int + 1)::text || '/' || chain_group from public.uir_mcdo_sends where uir_id = pg_temp.rid(103)),
  'received/true/store:59000000-0000-4000-8000-000000000002|red|CCTV', 'the pick re-decided the row: received, input_rev + 1, the new store''s chain');
select is((select count(*)::int from public.mcdo_chain_dirty where chain_group in ('store:59000000-0000-4000-8000-000000000001|red|CCTV', 'store:59000000-0000-4000-8000-000000000002|red|CCTV')), 2,
  'the old and the new chain are both marked dirty (failure caught: the old chain''s waiting reports never re-decided)');

-- (d) a sent report is never re-sent by a pick; a direct (privileged) pick change on it only flags edited_after_send (the watched tuple includes the pick)
update public.uir_mcdo_sends set state = 'sent', response_id = '81040' where uir_id = pg_temp.rid(104);
select set_config('pgtap.ev104', (select count(*)::text from public.uir_mcdo_send_events where uir_id = pg_temp.rid(104)), true);
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select is(public.mcdo_set_uir_store(pg_temp.rid(104), '59000000-0000-4000-8000-000000000002', '59000000-0000-4000-8000-000000000001', null), 'locked', 'pick RPC on a sent report: locked');
reset role;
select is((select mcdo_store_id::text from public.guard_uirs where id = pg_temp.rid(104))
          || '/' || (select count(*)::text = current_setting('pgtap.ev104') from public.uir_mcdo_send_events where uir_id = pg_temp.rid(104)),
  '59000000-0000-4000-8000-000000000002/true', 'locked: the pick is unchanged and no event was written (failure caught: a pick re-sending a sent report)');
update public.uir_mcdo_sends set edited_after_send = false where uir_id = pg_temp.rid(104);
update public.guard_uirs set mcdo_store_id = '59000000-0000-4000-8000-000000000001' where id = pg_temp.rid(104);
select is((select state || '/' || edited_after_send::text from public.uir_mcdo_sends where uir_id = pg_temp.rid(104)), 'sent/true',
  'a pick change on a sent row flags edited_after_send and moves nothing (failure caught: the sync trigger ignoring the new column)');

-- (e) a site moving between roving posts re-decides its fallback reports (a report with no detachment_id follows its site)
select pg_temp.rmk(106, null, '50000000-0000-4000-8000-000000000011', '59000000-0000-4000-8000-000000000001');
select is(pg_temp.grp(106), 'store:59000000-0000-4000-8000-000000000001|red|CCTV', 'fixture: the fallback report is picked through its site''s roving post (insert guard uses the effective post)');
select pg_temp.rmk(107, 'd0000000-0000-4000-8000-000000000001');
update public.uir_mcdo_sends set state = 'queued', ai_tidy = 'applied', prepared_input_rev = input_rev where uir_id = pg_temp.rid(107);
select set_config('pgtap.rev106', (select input_rev::text from public.uir_mcdo_sends where uir_id = pg_temp.rid(106)), true);
select set_config('pgtap.rev107', (select input_rev::text from public.uir_mcdo_sends where uir_id = pg_temp.rid(107)), true);
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"a0000000-0000-4000-8000-000000000005","role":"authenticated"}', true);
select lives_ok($$ update public.stores set detachment_id = 'd0000000-0000-4000-8000-000000000012' where id = '50000000-0000-4000-8000-000000000011' $$,
  'an admin can move a site between posts (failure caught: the new trigger refusing a master-list store edit)');
select lives_ok($$ update public.stores set detachment_id = 'd0000000-0000-4000-8000-000000000012' where id = '50000000-0000-4000-8000-000000000012' $$,
  'moving a site that has no reports of its own works too');
reset role;
select is((select state || '/' || (input_rev = current_setting('pgtap.rev106')::int + 1)::text || '/' || coalesce(chain_group, 'null') from public.uir_mcdo_sends where uir_id = pg_temp.rid(106)),
  'received/true/null', 'the move re-decided the fallback report: pick A is not on post Y''s list, so the key is no longer store:A (failure caught: a report sent to a store of the post it left)');
select is((select state || '/' || (input_rev = current_setting('pgtap.rev107')::int)::text from public.uir_mcdo_sends where uir_id = pg_temp.rid(107)), 'queued/true',
  'a move with no fallback reports re-decides nothing else (failure caught: an empty id list read as NULL = every send re-decided)');

-- ---- trigger shape ----------------------------------------------------------------------------------------------------------------------
select ok((select p.prosecdef and exists (select 1 from unnest(p.proconfig) c where c like 'search_path=%')
             from pg_proc p where p.proname = 'guard_uirs_mcdo_send_sync' and p.pronamespace = 'public'::regnamespace),
          'the trigger function is SECURITY DEFINER with a pinned search_path');
select ok((select count(*) = 1 from pg_trigger t where t.tgrelid = 'public.guard_uirs'::regclass and t.tgname = 'trg_mcdo_send_sync' and not t.tgisinternal
             and (t.tgtype & 1) = 1 and (t.tgtype & 4) = 4 and (t.tgtype & 16) = 16 and (t.tgtype & 2) = 0),
          'trg_mcdo_send_sync is one AFTER ROW trigger on INSERT and UPDATE');

select * from finish();
rollback;
