-- Proof for public.mcdo_save_type_mapping (UIR -> McDo auto-send, review R9-B1): the mapping write, the unlocked reports of that type
-- sent back through the classifier and the mapping_version bump are ONE transaction; a failure rolls all of it back; no session
-- role can call it. Runs as the privileged connection, then as the real session roles. Synthetic fixtures only; everything rolls
-- back. Run by `supabase test db`.
begin;
create extension if not exists pgtap with schema extensions;
select plan(41);

insert into auth.users (id, email, aud, role) values
  ('a0000000-0000-4000-8000-0000000000a4', 'pgtap-mapsave-guard@pgtap.invalid', 'authenticated', 'authenticated'),
  ('a0000000-0000-4000-8000-0000000000a7', 'pgtap-mapsave-actor@pgtap.invalid', 'authenticated', 'authenticated');
insert into public.clients (id, name) values ('c0000000-0000-4000-8000-0000000000a1', 'McDonalds');
insert into public.detachments (id, name, area, city, client_id, start_date) values
  ('d0000000-0000-4000-8000-0000000000a1', 'pgTAP MapSave D1', 'NCR', 'Pgtap City', 'c0000000-0000-4000-8000-0000000000a1', '2025-01-01');
insert into public.employees (id, employee_type, user_id) values ('e0000000-0000-4000-8000-0000000000a2', 'guard', 'a0000000-0000-4000-8000-0000000000a4');
update public.mcdo_form_settings set mcdo_client_id = 'c0000000-0000-4000-8000-0000000000a1';
update public.mcdo_mapping_state set mapping_version = 1;   -- the version lives in mcdo_mapping_state (the settings column was dropped, #2248)

-- two approved UIRs of one type (the trigger creates each send row in `received`); one is queued, one already sent (locked)
insert into public.guard_uirs (id, guard_id, submitted_by, detachment_id, review_status, incident_date, incident_type, risk_category, what_text) values
  ('b1000000-0000-4000-8000-0000000000a1', 'e0000000-0000-4000-8000-0000000000a2', 'a0000000-0000-4000-8000-0000000000a4', 'd0000000-0000-4000-8000-0000000000a1',
   'approved', '2026-11-01 02:00+00', 'pgTAP Mapped Type', 'blue', 'synthetic one'),
  ('b1000000-0000-4000-8000-0000000000a2', 'e0000000-0000-4000-8000-0000000000a2', 'a0000000-0000-4000-8000-0000000000a4', 'd0000000-0000-4000-8000-0000000000a1',
   'approved', '2026-11-01 03:00+00', 'pgTAP Mapped Type', 'blue', 'synthetic two');
-- two reports of ANOTHER type: one queued, one sent (queued ones must survive a save of the first type without a re-classify)
insert into public.guard_uirs (id, guard_id, submitted_by, detachment_id, review_status, incident_date, incident_type, risk_category, what_text) values
  ('b1000000-0000-4000-8000-0000000000a3', 'e0000000-0000-4000-8000-0000000000a2', 'a0000000-0000-4000-8000-0000000000a4', 'd0000000-0000-4000-8000-0000000000a1',
   'approved', '2026-11-01 04:00+00', 'pgTAP Other Type', 'blue', 'synthetic three'),
  ('b1000000-0000-4000-8000-0000000000a4', 'e0000000-0000-4000-8000-0000000000a2', 'a0000000-0000-4000-8000-0000000000a4', 'd0000000-0000-4000-8000-0000000000a1',
   'approved', '2026-11-01 05:00+00', 'pgTAP Other Type', 'blue', 'synthetic four');
update public.uir_mcdo_sends set state = 'queued', ready_at = now() - interval '1 minute', mapping_version = 1
 where uir_id in ('b1000000-0000-4000-8000-0000000000a1', 'b1000000-0000-4000-8000-0000000000a3');
update public.uir_mcdo_sends set state = 'sent', response_id = 'pgtap-resp-2', sent_at = now(), mapping_version = 1 where uir_id = 'b1000000-0000-4000-8000-0000000000a4';
update public.uir_mcdo_sends set state = 'sent', response_id = 'pgtap-resp-1', sent_at = now() where uir_id = 'b1000000-0000-4000-8000-0000000000a2';
-- a fixed, old updated_at: the re-stamp must not touch it (it is the watchdogs' progress clock)
update public.uir_mcdo_sends set updated_at = '2026-11-01 00:00+00' where uir_id = 'b1000000-0000-4000-8000-0000000000a3';
create temp table before_rev as select input_rev from public.uir_mcdo_sends where uir_id = 'b1000000-0000-4000-8000-0000000000a1';
create temp table before_rev3 as select input_rev from public.uir_mcdo_sends where uir_id = 'b1000000-0000-4000-8000-0000000000a3';

-- ===== insert: mapping + version + invalidation land together ===============================================================
select is(
  public.mcdo_save_type_mapping(null, 'blue', 'pgTAP Mapped Type', 'Robbery', false, true, 'a0000000-0000-4000-8000-0000000000a7'),
  2, 'insert: returns the bumped mapping_version');
select is((select mcdo_type || '/' || active::text || '/' || updated_by::text from public.mcdo_type_mappings where our_colour = 'blue' and our_type = 'pgTAP Mapped Type'),
          'Robbery/true/a0000000-0000-4000-8000-0000000000a7', 'insert: the mapping row is written');
select is((select mapping_version from public.mcdo_mapping_state), 2, 'insert: mcdo_mapping_state is bumped');
select hasnt_column('public', 'mcdo_form_settings', 'mapping_version', 'insert: the dropped settings.mapping_version column is not back (#2248)');
select is((select state from public.uir_mcdo_sends where uir_id = 'b1000000-0000-4000-8000-0000000000a1'), 'received',
          'insert: the unlocked report of that type is sent back through the classifier');
select is((select input_rev from public.uir_mcdo_sends where uir_id = 'b1000000-0000-4000-8000-0000000000a1'), (select input_rev + 1 from before_rev),
          'insert: its input_rev moved, so an in-flight claim can no longer begin');
select is((select state from public.uir_mcdo_sends where uir_id = 'b1000000-0000-4000-8000-0000000000a2'), 'sent', 'insert: a sent (locked) report is left alone');

-- unaffected types are re-stamped, not dropped
select is((select state || '/' || mapping_version::text from public.uir_mcdo_sends where uir_id = 'b1000000-0000-4000-8000-0000000000a3'), 'queued/2',
          'insert: a queued report of ANOTHER type stays queued and is re-stamped to the new mapping_version');
select is((select mapping_version from public.uir_mcdo_sends where uir_id = 'b1000000-0000-4000-8000-0000000000a4'), 1,
          'insert: a sent report of another type is not re-stamped');
select is((select input_rev from public.uir_mcdo_sends where uir_id = 'b1000000-0000-4000-8000-0000000000a3'), (select input_rev from before_rev3),
          'insert: the re-stamped report was not sent back through the classifier (input_rev unchanged)');

select is((select updated_at from public.uir_mcdo_sends where uir_id = 'b1000000-0000-4000-8000-0000000000a3'), '2026-11-01 00:00+00'::timestamptz,
          'insert: the re-stamp leaves updated_at alone (the watchdog clocks are not reset)');

-- ===== an SA override is stored only while the type has no active mapping (checked in the transition itself) ================
-- a1 is of the type mapped above: the status lands, the override is dropped
select is(public.mcdo_transition('b1000000-0000-4000-8000-0000000000a1', array['received'], null, 'received',
            '{"mcdo_status":"CASE CLOSED","status_source":"sa","override_mcdo_type":"Burnt Light Bulb","override_by":"a0000000-0000-4000-8000-0000000000a7"}'::jsonb,
            'a0000000-0000-4000-8000-0000000000a7', 'sa', 'approval_choice'),
          true, 'override for a now-mapped type: the transition still succeeds');
select is((select override_mcdo_type is null and override_by is null from public.uir_mcdo_sends where uir_id = 'b1000000-0000-4000-8000-0000000000a1'),
          true, 'override for a now-mapped type: the override is not stored');
select is((select mcdo_status || '/' || status_source from public.uir_mcdo_sends where uir_id = 'b1000000-0000-4000-8000-0000000000a1'),
          'CASE CLOSED/sa', 'override for a now-mapped type: the SA status choice is stored');
-- a3 is of a type with no mapping (held): the override is stored
select is(public.mcdo_transition('b1000000-0000-4000-8000-0000000000a3', array['queued'], null, 'queued',
            '{"override_mcdo_type":"Burnt Light Bulb","override_by":"a0000000-0000-4000-8000-0000000000a7"}'::jsonb,
            'a0000000-0000-4000-8000-0000000000a7', 'sa', 'approval_choice'),
          true, 'override for a held type: the transition succeeds');
select is((select override_mcdo_type from public.uir_mcdo_sends where uir_id = 'b1000000-0000-4000-8000-0000000000a3'),
          'Burnt Light Bulb', 'override for a held type: the override is stored');

-- a sender holding the old version can no longer begin (the barrier is part of the same commit)
update public.uir_mcdo_sends set state = 'sending', claim_id = 'c1a10000-0000-4000-8000-0000000000a1', claimed_at = now(), store_hash = 'sh1',
       mapping_version = 1 where uir_id = 'b1000000-0000-4000-8000-0000000000a1';
update public.mcdo_form_settings set lease_owner = 'ee000000-0000-4000-8000-0000000000a1', lease_expires_at = now() + interval '10 minutes',
       new_enabled = true, send_paused_at = null, ai_paused_at = null, backoff_until = null;
update public.mcdo_form_targets set approved_hash = 'dh1' where target = 'mcdo';
select is(public.mcdo_send_begin_attempt('b1000000-0000-4000-8000-0000000000a1', 'ee000000-0000-4000-8000-0000000000a1',
            'c1a10000-0000-4000-8000-0000000000a1', (select input_rev from public.uir_mcdo_sends where uir_id = 'b1000000-0000-4000-8000-0000000000a1'),
            '{"a":"b"}'::jsonb, 'ph', 'dh1', 1, 'sh1'), null,
          'a begin on the old mapping version is refused after the save');

-- ===== a duplicate insert raises 23505 and changes nothing ===================================================================
select throws_ok($$ select public.mcdo_save_type_mapping(null, 'blue', 'pgTAP Mapped Type', 'Other', false, true, null) $$, '23505', null,
                 'insert: a second mapping for the same type raises unique_violation');
select is((select mapping_version from public.mcdo_mapping_state), 2, 'duplicate insert: mapping_version unchanged');

-- ===== update by id ==========================================================================================================
select is(
  public.mcdo_save_type_mapping((select id from public.mcdo_type_mappings where our_colour = 'blue' and our_type = 'pgTAP Mapped Type'),
                                'red', 'ignored by update', null, true, false, 'a0000000-0000-4000-8000-0000000000a7'),
  3, 'update: returns the next mapping_version');
select is((select mcdo_type is null and ongoing and not active from public.mcdo_type_mappings where our_colour = 'blue' and our_type = 'pgTAP Mapped Type'),
          true, 'update: hold (null), ongoing and inactive are written; colour and type are the row''s own');
select is((select count(*)::int from public.mcdo_type_mappings where our_type = 'ignored by update'), 0, 'update: the colour/type arguments cannot rewrite the row');

-- ===== a padded incident type is the same type as its trimmed mapping (the app resolves it trimmed) ===========================
select is(public.mcdo_js_trim(E'\u00a0 pgTAP \t\n'), 'pgTAP', 'mcdo_js_trim strips what JavaScript trim strips (a non-breaking space included)');
insert into public.guard_uirs (id, guard_id, submitted_by, detachment_id, review_status, incident_date, incident_type, risk_category, what_text) values
  ('b1000000-0000-4000-8000-0000000000a5', 'e0000000-0000-4000-8000-0000000000a2', 'a0000000-0000-4000-8000-0000000000a4', 'd0000000-0000-4000-8000-0000000000a1',
   'approved', '2026-11-01 06:00+00', 'pgTAP Pad Type ', 'blue', 'synthetic five'),
  ('b1000000-0000-4000-8000-0000000000a6', 'e0000000-0000-4000-8000-0000000000a2', 'a0000000-0000-4000-8000-0000000000a4', 'd0000000-0000-4000-8000-0000000000a1',
   'approved', '2026-11-01 07:00+00', E'\u00a0pgTAP Pad Type', 'blue', 'synthetic six');
update public.uir_mcdo_sends set state = 'queued', ready_at = now() - interval '1 minute', mapping_version = (select mapping_version from public.mcdo_mapping_state)
 where uir_id in ('b1000000-0000-4000-8000-0000000000a5', 'b1000000-0000-4000-8000-0000000000a6');
create temp table pad_before as select uir_id, input_rev from public.uir_mcdo_sends
 where uir_id in ('b1000000-0000-4000-8000-0000000000a5', 'b1000000-0000-4000-8000-0000000000a6');
select public.mcdo_save_type_mapping(null, 'blue', 'pgTAP Pad Type', 'Robbery', true, true, 'a0000000-0000-4000-8000-0000000000a7');
select is((select count(*)::int from public.uir_mcdo_sends s join pad_before b using (uir_id) where s.state = 'received' and s.input_rev = b.input_rev + 1),
          2, 'a queued report whose type is padded (space, non-breaking space) is invalidated by a save of the trimmed type');
select is((select count(*)::int from public.uir_mcdo_sends where uir_id in ('b1000000-0000-4000-8000-0000000000a5', 'b1000000-0000-4000-8000-0000000000a6')
                and mapping_version is null),
          2, 'and it is NOT re-stamped to the new mapping_version (the invalidation cleared the stamp)');
select is((select count(*)::int from public.uir_mcdo_sends where uir_id in ('b1000000-0000-4000-8000-0000000000a5', 'b1000000-0000-4000-8000-0000000000a6')
                and chain_group = 'd0000000-0000-4000-8000-0000000000a1|blue|pgTAP Pad Type'),
          2, 'padded-type reports join the trimmed type''s chain group');
select is(public.mcdo_chain_group('d0000000-0000-4000-8000-0000000000a1', 'blue', 'pgTAP Pad Type '), 'd0000000-0000-4000-8000-0000000000a1|blue|pgTAP Pad Type',
          'chain group: a padded type resolves to the trimmed mapping and key');

-- ===== rollback: any failure leaves the mapping, the version and the reports exactly as they were ============================
update public.uir_mcdo_sends set state = 'queued', ready_at = now() - interval '1 minute', claim_id = null, claimed_at = null
 where uir_id = 'b1000000-0000-4000-8000-0000000000a1';
update public.mcdo_type_mappings set mcdo_type = 'Robbery' where our_colour = 'blue' and our_type = 'pgTAP Mapped Type';
-- the LAST statement of the save (the bump of mcdo_mapping_state) fails, after the mapping write, the invalidation and the restamp
create function pg_temp.late_failure() returns trigger language plpgsql as $$ begin raise exception 'a late failure' using errcode = 'P0002'; end $$;
create trigger pgtap_late_failure before update on public.mcdo_mapping_state for each row execute function pg_temp.late_failure();
select throws_ok($$ select public.mcdo_save_type_mapping((select id from public.mcdo_type_mappings where our_colour = 'blue' and our_type = 'pgTAP Mapped Type'),
                                        'blue', 'x', 'Changed', false, true, null) $$, 'P0002', 'a late failure', 'a late failure raises');
drop trigger pgtap_late_failure on public.mcdo_mapping_state;
select is((select mcdo_type from public.mcdo_type_mappings where our_colour = 'blue' and our_type = 'pgTAP Mapped Type'), 'Robbery',
          'rollback: the mapping write is undone');
select is((select state from public.uir_mcdo_sends where uir_id = 'b1000000-0000-4000-8000-0000000000a1'), 'queued', 'rollback: the invalidation is undone');
select is((select count(*)::int from public.mcdo_mapping_state), 1, 'rollback: the mapping state row is back');
select throws_ok($$ select public.mcdo_save_type_mapping(-1, 'blue', 'x', 'y', false, true, null) $$, 'P0002', null, 'update of a missing id raises');

-- ===== the send-as-CASE-CLOSED tick (send_case_closed) =======================================================================
select is((select count(*)::int from pg_proc where proname = 'mcdo_save_type_mapping' and pronamespace = 'public'::regnamespace), 1,
          'tick: exactly one overload of the saver (the 7-argument one was dropped)');
select is((select count(*)::int from public.mcdo_type_mappings where our_type = 'Other Accident' and send_case_closed), 0,
          'tick: Other Accident is not seeded as CASE CLOSED (accidents stay FOR FOLLOW-UP)');
select is((select count(*)::int from public.mcdo_type_mappings where our_type = 'Cash Short' and send_case_closed),
          (select count(*)::int from public.mcdo_type_mappings where our_type = 'Cash Short'), 'tick: a seeded type (Cash Short) is ticked');
select public.mcdo_save_type_mapping(null, 'blue', 'pgTAP Tick Type', 'Robbery', false, true, 'a0000000-0000-4000-8000-0000000000a7');
select is((select send_case_closed from public.mcdo_type_mappings where our_type = 'pgTAP Tick Type'), false,
          'tick: a 7-argument call inserts the row unticked');
select public.mcdo_save_type_mapping(null, 'blue', 'pgTAP Tick Type Two', 'Robbery', false, true, 'a0000000-0000-4000-8000-0000000000a7', true);
select is((select send_case_closed from public.mcdo_type_mappings where our_type = 'pgTAP Tick Type Two'), true, 'tick: an insert with p_case_closed = true is ticked');
select public.mcdo_save_type_mapping((select id from public.mcdo_type_mappings where our_type = 'pgTAP Tick Type Two'), 'blue', 'x', 'Robbery', false, true,
                                     'a0000000-0000-4000-8000-0000000000a7');
select is((select send_case_closed from public.mcdo_type_mappings where our_type = 'pgTAP Tick Type Two'), true,
          'tick: an update that passes no p_case_closed keeps the row''s value');
select public.mcdo_save_type_mapping((select id from public.mcdo_type_mappings where our_type = 'pgTAP Tick Type Two'), 'blue', 'x', 'Robbery', false, true,
                                     'a0000000-0000-4000-8000-0000000000a7', false);
select is((select send_case_closed from public.mcdo_type_mappings where our_type = 'pgTAP Tick Type Two'), false, 'tick: an update with p_case_closed = false clears it');

-- ===== access: only service_role =============================================================================================
select is((select count(*)::int from pg_proc p, lateral aclexplode(p.proacl) a
            where p.oid = 'public.mcdo_save_type_mapping(bigint,text,text,text,boolean,boolean,uuid,boolean)'::regprocedure and a.grantee = 0),
          0, 'no EXECUTE for PUBLIC');
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"a0000000-0000-4000-8000-0000000000a7","role":"authenticated"}', true);
select throws_ok($$ select public.mcdo_save_type_mapping(null, 'blue', 'pgTAP Denied', 'Robbery', false, true, null) $$, '42501', null,
                 'an authenticated session (including an admin) cannot call it directly');
reset role;

select * from finish();
rollback;
