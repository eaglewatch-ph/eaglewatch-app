-- Proof for the UIR -> McDo sending RPCs (plan Task 2): lease, claim, begin/finish attempt, test attempts, recover,
-- chain decisions, generic transition, invalidate, reconcile. Runs as the privileged connection (the RPCs are service_role only;
-- the closure itself is proved in rls_uir_mcdo_sends.test.sql). Synthetic fixtures only; everything rolls back.
-- Run by `supabase test db`.
begin;
create extension if not exists pgtap with schema extensions;
select plan(316);

-- ---- fixtures -------------------------------------------------------------------------------------------------------------
insert into auth.users (id, email, aud, role) values
  ('a0000000-0000-4000-8000-000000000004', 'pgtap-mcdo-guard-sub@pgtap.invalid', 'authenticated', 'authenticated'),
  ('a0000000-0000-4000-8000-000000000007', 'pgtap-mcdo-actor@pgtap.invalid',     'authenticated', 'authenticated');
insert into public.clients (id, name) values
  ('c0000000-0000-4000-8000-000000000001', 'McDonalds'),
  ('c0000000-0000-4000-8000-000000000002', 'pgTAP Other Client');
insert into public.detachments (id, name, area, city, client_id, start_date) values
  ('d0000000-0000-4000-8000-000000000001', 'pgTAP McDo D1',  'NCR', 'Pgtap City', 'c0000000-0000-4000-8000-000000000001', '2025-01-01'),
  ('d0000000-0000-4000-8000-000000000002', 'pgTAP Other D2', 'NCR', 'Pgtap City', 'c0000000-0000-4000-8000-000000000002', '2025-01-01');
insert into public.employees (id, employee_type, user_id) values ('e0000000-0000-4000-8000-000000000002', 'guard', 'a0000000-0000-4000-8000-000000000004');
update public.mcdo_form_settings set mcdo_client_id = 'c0000000-0000-4000-8000-000000000001', new_enabled_at = null;

-- Owners / claims used throughout.
--   OWNER  ee000000-0000-4000-8000-000000000001   OTHER ee000000-0000-4000-8000-000000000002   CLAIM c1a10000-0000-4000-8000-000000000001
create function pg_temp.base() returns void language sql as $$
  update public.mcdo_form_settings set
    lease_owner = 'ee000000-0000-4000-8000-000000000001', lease_expires_at = now() + interval '10 minutes',
    new_enabled = true, backlog_enabled = true, backlog_paused = false,
    send_paused_at = null, ai_paused_at = null, backoff_until = null,
    consecutive_failures = 0, consecutive_uncertain = 0;
  update public.mcdo_mapping_state set mapping_version = 1;   -- begin_attempt reads the version from mcdo_mapping_state
  update public.mcdo_form_targets set approved_hash = 'dh1' where target = 'mcdo'
$$;
-- an approved McDo UIR (trigger creates its row in `received`)
create function pg_temp.mkr(n int) returns uuid language plpgsql as $$
declare v uuid := ('b1000000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid;
begin
  insert into public.guard_uirs (id, guard_id, submitted_by, detachment_id, review_status, incident_date, incident_type, risk_category, what_text)
  values (v, 'e0000000-0000-4000-8000-000000000002', 'a0000000-0000-4000-8000-000000000004', 'd0000000-0000-4000-8000-000000000001',
          'approved', '2026-11-01 02:00+00', 'Theft', 'blue', 'synthetic ' || n);
  return v;
end $$;
-- ... in `sending` under CLAIM with input_rev 1 and store_hash 'sh1'
create function pg_temp.mk(n int) returns uuid language plpgsql as $$
declare v uuid := pg_temp.mkr(n);
begin
  update public.uir_mcdo_sends set state = 'sending', claim_id = 'c1a10000-0000-4000-8000-000000000001', claimed_at = now(),
         store_hash = 'sh1', mapping_version = 1, ready_at = now() - interval '1 minute' where uir_id = v;
  return v;
end $$;
create function pg_temp.mkq(n int, p_day date) returns uuid language plpgsql as $$
declare v uuid := pg_temp.mkr(n);
begin
  update public.uir_mcdo_sends set state = 'queued', incident_day = p_day, ready_at = now() - interval '1 minute' where uir_id = v;
  return v;
end $$;
create function pg_temp.b(p_uir uuid, p_owner uuid default 'ee000000-0000-4000-8000-000000000001',
                          p_claim uuid default 'c1a10000-0000-4000-8000-000000000001', p_rev int default 1,
                          p_def text default 'dh1', p_map int default 1, p_store text default 'sh1') returns uuid language sql as $$
  select public.mcdo_send_begin_attempt(p_uir, p_owner, p_claim, p_rev, '{"a":"b"}'::jsonb, 'ph', p_def, p_map, p_store)
$$;
create function pg_temp.go(n int) returns uuid language plpgsql as $$
declare v uuid;
begin
  perform pg_temp.base();
  v := pg_temp.mk(n);
  return pg_temp.b(v);
end $$;
create function pg_temp.uir(n int) returns uuid language sql as $$ select ('b1000000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid $$;

-- ===== lease ===========================================================================================================
update public.mcdo_form_settings set lease_owner = null, lease_expires_at = null;
select is(public.mcdo_send_lease_acquire('ee000000-0000-4000-8000-000000000001', 60), true, 'lease: first owner acquires');
select is(public.mcdo_send_lease_acquire('ee000000-0000-4000-8000-000000000002', 60), false, 'lease: a second owner cannot while it is live');
select is(public.mcdo_send_lease_acquire('ee000000-0000-4000-8000-000000000001', 60), true, 'lease: the holder re-acquires');
select is(public.mcdo_send_lease_renew('ee000000-0000-4000-8000-000000000001', 120), true, 'lease: holder renews');
select is(public.mcdo_send_lease_renew('ee000000-0000-4000-8000-000000000002', 120), false, 'lease: a non-holder cannot renew');
select public.mcdo_send_lease_release('ee000000-0000-4000-8000-000000000002');
select is(public.mcdo_send_lease_renew('ee000000-0000-4000-8000-000000000001', 120), true, 'lease: a non-holder release changes nothing');
select public.mcdo_send_lease_release('ee000000-0000-4000-8000-000000000001');
select is(public.mcdo_send_lease_acquire('ee000000-0000-4000-8000-000000000002', 60), true, 'lease: acquirable after release');
update public.mcdo_form_settings set lease_expires_at = now() - interval '1 second';
select is(public.mcdo_send_lease_renew('ee000000-0000-4000-8000-000000000002', 60), false, 'lease: an expired lease cannot be renewed (lost)');
select is(public.mcdo_send_lease_acquire('ee000000-0000-4000-8000-000000000001', 60), true, 'lease: an expired lease can be taken over');

-- ===== claim ===========================================================================================================
select pg_temp.base();
select pg_temp.mkq(1, '2026-01-05'); select pg_temp.mkq(2, '2026-01-01'); select pg_temp.mkq(3, '2026-01-03');
select pg_temp.mkq(4, '2026-01-01');                                  -- same day as 2, filed later (same created_at; uir_id breaks the tie)
select pg_temp.mkq(5, '2025-12-01'); select pg_temp.mkq(6, '2025-12-02'); select pg_temp.mkq(7, '2025-12-03');
update public.uir_mcdo_sends set ready_at = now() + interval '1 hour' where uir_id = pg_temp.uir(5);      -- not ready yet
update public.uir_mcdo_sends set next_attempt_at = now() + interval '1 hour' where uir_id = pg_temp.uir(6); -- backing off
update public.uir_mcdo_sends set lane = 'new' where uir_id = pg_temp.uir(7);                               -- other lane

select is((select count(*)::int from public.mcdo_send_claim('backlog', 'ee000000-0000-4000-8000-000000000002', gen_random_uuid())), 0,
          'claim: no lease, no row');
select is((select uir_id from public.mcdo_send_claim('backlog', 'ee000000-0000-4000-8000-000000000001', 'c1a10000-0000-4000-8000-0000000000aa')),
          pg_temp.uir(2), 'claim: oldest incident day first (not-ready, backing-off and other-lane rows skipped)');
select is((select state || '/' || claim_id::text from public.uir_mcdo_sends where uir_id = pg_temp.uir(2)),
          'sending/c1a10000-0000-4000-8000-0000000000aa', 'claim: row is now sending under the claim id');
select is((select uir_id from public.mcdo_send_claim('backlog', 'ee000000-0000-4000-8000-000000000001', gen_random_uuid())), pg_temp.uir(4), 'claim: same day -> filed_at then uir_id');
select is((select uir_id from public.mcdo_send_claim('backlog', 'ee000000-0000-4000-8000-000000000001', gen_random_uuid())), pg_temp.uir(3), 'claim: next day');
select is((select uir_id from public.mcdo_send_claim('backlog', 'ee000000-0000-4000-8000-000000000001', gen_random_uuid())), pg_temp.uir(1), 'claim: last ready row');
select is((select count(*)::int from public.mcdo_send_claim('backlog', 'ee000000-0000-4000-8000-000000000001', gen_random_uuid())), 0, 'claim: nothing left');
select is((select uir_id from public.mcdo_send_claim('new', 'ee000000-0000-4000-8000-000000000001', gen_random_uuid())), pg_temp.uir(7), 'claim: the new lane claims its own row');
-- park the claimed rows so later tests see a clean queue
update public.uir_mcdo_sends set state = 'not_eligible', claim_id = null where uir_id in (pg_temp.uir(1), pg_temp.uir(2), pg_temp.uir(3), pg_temp.uir(4), pg_temp.uir(5), pg_temp.uir(6), pg_temp.uir(7));

-- ===== begin_attempt: refusals (one row, many refusals; none inserts an attempt) ===========================================
select pg_temp.base();
select pg_temp.mk(11);
select is(pg_temp.b(pg_temp.uir(11)) is not null, true, 'begin: (sanity) the happy path works on a fresh row');
-- the sanity call consumed row 11 (it now has a dispatching attempt); refusals use row 12
select pg_temp.mk(12);

select is(pg_temp.b(pg_temp.uir(12), p_owner => 'ee000000-0000-4000-8000-000000000002'), null, 'begin refuses: wrong lease owner');
update public.mcdo_form_settings set lease_expires_at = now() - interval '1 second';
select is(pg_temp.b(pg_temp.uir(12)), null, 'begin refuses: lease expired');
select pg_temp.base();
update public.uir_mcdo_sends set state = 'queued' where uir_id = pg_temp.uir(12);
select is(pg_temp.b(pg_temp.uir(12)), null, 'begin refuses: row not sending');
update public.uir_mcdo_sends set state = 'sending' where uir_id = pg_temp.uir(12);
select is(pg_temp.b(pg_temp.uir(12), p_claim => 'c1a10000-0000-4000-8000-0000000000bb'), null, 'begin refuses: another claim id');
select is(pg_temp.b(pg_temp.uir(12), p_rev => 2), null, 'begin refuses: input_rev moved');
alter table public.guard_uirs disable trigger trg_mcdo_send_sync;
alter table public.guard_uirs disable trigger trg_mcdo_send_sync_ins;
alter table public.guard_uirs disable trigger trg_mcdo_send_sync_upd;
update public.guard_uirs set deleted_at = now() where id = pg_temp.uir(12);
select is(pg_temp.b(pg_temp.uir(12)), null, 'begin refuses: UIR deleted');
update public.guard_uirs set deleted_at = null, review_status = 'rejected' where id = pg_temp.uir(12);
select is(pg_temp.b(pg_temp.uir(12)), null, 'begin refuses: UIR rejected');
alter table public.guard_uirs disable trigger trg_guard_uirs_client_id;
update public.guard_uirs set review_status = 'approved', client_id = null where id = pg_temp.uir(12);
select is((select client_id is null from public.guard_uirs where id = pg_temp.uir(12)), true, 'begin: (setup) the UIR has no client');
select is(pg_temp.b(pg_temp.uir(12)), null, 'begin refuses: the UIR has a NULL client_id');
update public.guard_uirs set client_id = 'c0000000-0000-4000-8000-000000000001' where id = pg_temp.uir(12);
alter table public.guard_uirs enable trigger trg_guard_uirs_client_id;
update public.guard_uirs set review_status = 'approved' where id = pg_temp.uir(12);
alter table public.guard_uirs enable trigger trg_mcdo_send_sync;
alter table public.guard_uirs enable trigger trg_mcdo_send_sync_ins;
alter table public.guard_uirs enable trigger trg_mcdo_send_sync_upd;
select isnt(pg_temp.b(pg_temp.uir(12)), null, 'begin: (control) the same row passes once the UIR is eligible again');
select pg_temp.mk(13);
update public.mcdo_form_settings set backlog_enabled = false;
select is(pg_temp.b(pg_temp.uir(13)), null, 'begin refuses: backlog switch off');
select pg_temp.base();
update public.uir_mcdo_sends set lane = 'new' where uir_id = pg_temp.uir(13);
update public.mcdo_form_settings set new_enabled = false;
select is(pg_temp.b(pg_temp.uir(13)), null, 'begin refuses: new switch off');
select pg_temp.base();
update public.mcdo_form_settings set backlog_paused = true;
update public.uir_mcdo_sends set lane = 'backlog' where uir_id = pg_temp.uir(13);
select is(pg_temp.b(pg_temp.uir(13)), null, 'begin refuses: backlog paused');
select pg_temp.base();
update public.uir_mcdo_sends set lane = 'new' where uir_id = pg_temp.uir(13);
update public.mcdo_form_settings set backlog_paused = true;
select isnt(pg_temp.b(pg_temp.uir(13)), null, 'begin: (control) backlog_paused does not stop the new lane');
select pg_temp.base();
select pg_temp.mk(14);
update public.mcdo_form_settings set send_paused_at = now();
select is(pg_temp.b(pg_temp.uir(14)), null, 'begin refuses: send_paused_at');
select pg_temp.base();
update public.mcdo_form_settings set ai_paused_at = now();
select is(pg_temp.b(pg_temp.uir(14)), null, 'begin refuses: ai_paused_at');
select pg_temp.base();
update public.mcdo_form_settings set backoff_until = now() + interval '5 minutes';
select is(pg_temp.b(pg_temp.uir(14)), null, 'begin refuses: backoff_until in the future');
select pg_temp.base();
select is(pg_temp.b(pg_temp.uir(14), p_map => 2), null, 'begin refuses: mapping version moved');
select is(pg_temp.b(pg_temp.uir(14), p_store => 'other'), null, 'begin refuses: store hash moved');
select is(pg_temp.b(pg_temp.uir(14), p_def => 'dh2'), null, 'begin refuses: definition hash differs from the approved hash');
update public.mcdo_form_targets set approved_hash = null where target = 'mcdo';
select is(pg_temp.b(pg_temp.uir(14)), null, 'begin refuses: no approved definition hash');
select pg_temp.base();
-- chain generation
update public.uir_mcdo_sends set chain_group = 'G-chain', chain_generation = 5 where uir_id = pg_temp.uir(14);
insert into public.mcdo_chain_dirty (chain_group, generation) values ('G-chain', 6);
select is(pg_temp.b(pg_temp.uir(14)), null, 'begin refuses: a newer chain generation is waiting');
update public.mcdo_chain_dirty set generation = 5 where chain_group = 'G-chain';
select isnt(pg_temp.b(pg_temp.uir(14)), null, 'begin: (control) a marker at the row''s own generation does not block');
-- receipt and dispatching attempt
select pg_temp.mk(15);
insert into public.mcdo_receipts (response_id, uir_id, source) values ('5001', pg_temp.uir(15), 'manual');
select is(pg_temp.b(pg_temp.uir(15)), null, 'begin refuses: a receipt exists for the UIR');
select pg_temp.mk(16);
insert into public.uir_mcdo_attempts (uir_id, target, claim_id, payload, payload_hash, definition_hash, phase)
values (pg_temp.uir(16), 'mcdo', 'c1a10000-0000-4000-8000-000000000001', '{}'::jsonb, 'h', 'd', 'dispatching');
select is(pg_temp.b(pg_temp.uir(16)), null, 'begin refuses: an unresolved dispatching attempt exists');
-- the happy path wrote exactly what it should, and a duplicate call is refused
select is((select count(*)::int from public.uir_mcdo_attempts where uir_id = pg_temp.uir(11) and target = 'mcdo' and phase = 'dispatching' and payload_hash = 'ph'), 1,
          'begin: one dispatching attempt was recorded with its payload hash');
select is(pg_temp.b(pg_temp.uir(11)), null, 'begin: a second begin on the same row is refused (attempt unresolved)');

-- ===== #2231: a UIR with an unrepaired mcdo_trigger_errors row is not sent until mcdo_reconcile repairs it ======================
-- Production failure: a failed marker flush rolls the statement's send-row changes back, so an edited row stays 'queued' with its OLD input_rev
-- and an error row; without this fence the sender claims and POSTs the stale text before the daily repair runs.
select pg_temp.base();
select pg_temp.mkq(400, '1999-01-01'); select pg_temp.mkq(401, '1999-01-02');   -- 400 is the older row, so it would be claimed first
insert into public.mcdo_trigger_errors (uir_id, sqlstate) values (pg_temp.uir(400), 'XX000');
select is((select uir_id from public.mcdo_send_claim('backlog', 'ee000000-0000-4000-8000-000000000001', gen_random_uuid())), pg_temp.uir(401),
          'fence: claim skips the queued row with an unrepaired error row and takes the next one (another UIR''s error does not block 401)');
select is((select count(*)::int from public.mcdo_send_claim('backlog', 'ee000000-0000-4000-8000-000000000001', gen_random_uuid()) c where c.uir_id = pg_temp.uir(400))
          || '/' || (select state from public.uir_mcdo_sends where uir_id = pg_temp.uir(400)), '0/queued',
          'fence: and a second claim still does not take it (it stays queued, no spin)');
update public.mcdo_trigger_errors set repaired_at = now() where uir_id = pg_temp.uir(400);
select is((select uir_id from public.mcdo_send_claim('backlog', 'ee000000-0000-4000-8000-000000000001', gen_random_uuid())), pg_temp.uir(400),
          'fence: once the error row is repaired the row is claimable again');
select pg_temp.base();
select pg_temp.mk(402); select pg_temp.mk(403);
insert into public.mcdo_trigger_errors (uir_id, sqlstate) values (pg_temp.uir(402), 'XX000');
select is(pg_temp.b(pg_temp.uir(402)), null, 'fence: begin_attempt refuses a sending row with an unrepaired error row');
select is((select count(*)::int from public.uir_mcdo_attempts where uir_id = pg_temp.uir(402)), 0, 'fence: and records no attempt');
select isnt(pg_temp.b(pg_temp.uir(403)), null, 'fence: (control) begin_attempt for a different UIR is not blocked by 402''s error row');
update public.mcdo_trigger_errors set repaired_at = now() where uir_id = pg_temp.uir(402);
select isnt(pg_temp.b(pg_temp.uir(402)), null, 'fence: once the error row is repaired begin_attempt passes');
update public.uir_mcdo_sends set state = 'not_eligible', claim_id = null where uir_id in (pg_temp.uir(400), pg_temp.uir(401), pg_temp.uir(402), pg_temp.uir(403));   -- park, as above

-- ===== mcdo_bump_chain_dirty: callable by service_role (SECURITY DEFINER; the role itself can only SELECT the table) ==========
set local role service_role;
select lives_ok($$ select public.mcdo_bump_chain_dirty('G-bump') $$, 'bump_chain_dirty: service_role can call it');
select lives_ok($$ select public.mcdo_bump_chain_dirty('G-bump') $$, 'bump_chain_dirty: and again (the update branch)');
reset role;
select ok((select count(*) = 1 and bool_and(generation > 0) from public.mcdo_chain_dirty where chain_group = 'G-bump'), 'bump_chain_dirty: one marker with a generation');

-- ===== finish_attempt ==================================================================================================
create temp table att(n int primary key, id uuid);
insert into att select n, pg_temp.go(n) from generate_series(21, 28) n;

select is(public.mcdo_send_finish_attempt((select id from att where n = 21), 'sent', 201, '9001'), true, 'finish sent: applied');
select is((select state || '/' || response_id || '/' || (sent_attempt_id = (select id from att where n = 21))::text || '/' || (sent_at is not null)::text
             from public.uir_mcdo_sends where uir_id = pg_temp.uir(21)), 'sent/9001/true/true', 'finish sent: row is sent with response id, attempt link and time');
select is((select source from public.mcdo_receipts where uir_id = pg_temp.uir(21) and response_id = '9001'), 'sent', 'finish sent: a receipt was written');
select is((select phase || '/' || outcome || '/' || http_status::text from public.uir_mcdo_attempts where id = (select id from att where n = 21)), 'replied/sent/201', 'finish sent: attempt resolved');
select is(public.mcdo_send_finish_attempt((select id from att where n = 21), 'sent', 201, '9001'), false, 'finish: once only');

select is(public.mcdo_send_finish_attempt((select id from att where n = 22), 'uncertain', null, null), true, 'finish uncertain: applied');
select is((select state from public.uir_mcdo_sends where uir_id = pg_temp.uir(22)), 'uncertain', 'finish uncertain: row is uncertain');
select is((select consecutive_uncertain from public.mcdo_form_settings), 1, 'finish uncertain: counted');
select public.mcdo_send_finish_attempt((select id from att where n = 23), 'sent', 201, '9003');
select is((select consecutive_uncertain + consecutive_failures from public.mcdo_form_settings), 0, 'finish sent: resets both counters');

select public.mcdo_send_finish_attempt((select id from att where n = 24), 'rejected', 400, null);
select is((select state || '/' || (next_attempt_at > now())::text || '/' || coalesce(claim_id::text, 'null') from public.uir_mcdo_sends where uir_id = pg_temp.uir(24)),
          'queued/true/null', 'finish rejected: back to queued with a retry time, claim released');
select is((select consecutive_failures from public.mcdo_form_settings), 1, 'finish rejected: failure counted');
select public.mcdo_send_finish_attempt((select id from att where n = 25), 'throttled', 429, null, now() + interval '2 hours');
select is((select next_attempt_at = now() + interval '2 hours' from public.uir_mcdo_sends where uir_id = pg_temp.uir(25)), true, 'finish throttled: honours the given retry time');
select throws_ok($$ select public.mcdo_send_finish_attempt((select id from att where n = 26), 'sent', 201, null) $$, null, null, 'finish sent without a response id raises');
select is((select phase from public.uir_mcdo_attempts where id = (select id from att where n = 26)), 'dispatching', 'finish: the failed call left the attempt dispatching');
select throws_ok($$ select public.mcdo_send_finish_attempt((select id from att where n = 26), 'bogus', null, null) $$, null, null, 'finish: unknown outcome raises');

-- late receipt on an abandoned attempt
update public.uir_mcdo_attempts set phase = 'abandoned', finished_at = now() where id in (select id from att where n in (27, 28));
update public.uir_mcdo_sends set state = 'uncertain', claim_id = null where uir_id in (pg_temp.uir(27), pg_temp.uir(28));
select is(public.mcdo_send_finish_attempt((select id from att where n = 28), 'rejected', 400, null), false, 'finish: only `sent` is accepted on an abandoned attempt');
select is((select state from public.uir_mcdo_sends where uir_id = pg_temp.uir(28)), 'uncertain', 'finish: a refused late reply leaves the row alone');
select is(public.mcdo_send_finish_attempt((select id from att where n = 27), 'sent', 201, '9007'), true, 'finish: late receipt on an abandoned attempt is accepted');
select is((select state || '/' || response_id from public.uir_mcdo_sends where uir_id = pg_temp.uir(27)), 'sent/9007', 'finish: late receipt moves uncertain -> sent');
select is((select count(*)::int from public.mcdo_receipts where uir_id = pg_temp.uir(27)), 1, 'finish: late receipt wrote the receipt');

-- append-only guards
select throws_ok($$ update public.uir_mcdo_attempts set payload_hash = 'tampered' where id = (select id from att where n = 21) $$, null, null, 'attempts: columns are immutable');
select throws_ok($$ delete from public.uir_mcdo_attempts where id = (select id from att where n = 21) $$, null, null, 'attempts: rows cannot be deleted');
select throws_ok($$ update public.uir_mcdo_attempts set phase = 'dispatching' where id = (select id from att where n = 21) $$, null, null, 'attempts: a resolved attempt cannot be re-opened');
select throws_ok($$ update public.mcdo_receipts set source = 'manual' where uir_id = pg_temp.uir(21) $$, null, null, 'receipts: immutable');

-- ===== recover =========================================================================================================
select pg_temp.base();
select pg_temp.mk(31);                                                                                       -- stale claim, no attempt
update public.uir_mcdo_sends set claimed_at = now() - interval '10 minutes' where uir_id = pg_temp.uir(31);
select pg_temp.mk(32);                                                                                       -- fresh claim
select pg_temp.go(33);                                                                                       -- dispatching attempt (will be stale)
select is(public.mcdo_send_recover(240), 1, 'recover: only the stale claim without an attempt was touched');
select is((select state || '/' || coalesce(claim_id::text, 'null') from public.uir_mcdo_sends where uir_id = pg_temp.uir(31)), 'queued/null', 'recover: stale claim -> queued');
select is((select state from public.uir_mcdo_sends where uir_id = pg_temp.uir(32)), 'sending', 'recover: a fresh claim is left alone');
select is((select phase from public.uir_mcdo_attempts where uir_id = pg_temp.uir(33)), 'dispatching', 'recover: a fresh dispatching attempt is left alone');

-- test attempt (set up its target first)
update public.mcdo_form_targets set form_url = 'https://forms.office.com/r/pgtap', form_id = 'TESTFORM', tenant_id = 't', owner_id = 'o' where target = 'test';
update public.mcdo_form_targets set form_id = null where target = 'mcdo';
create temp table tatt(id uuid);
insert into tatt select public.mcdo_test_begin_attempt(pg_temp.uir(32), 'a0000000-0000-4000-8000-000000000007', '{"a":"b"}'::jsonb, 'ph', 'dh1', 'MCDOFORM');

select is(public.mcdo_send_recover(-1) >= 3, true, 'recover: with a negative threshold everything unresolved is stale (claim, mcdo attempt, test attempt)');
select is((select state from public.uir_mcdo_sends where uir_id = pg_temp.uir(32)), 'queued', 'recover: row 32 (sending, test attempt only) -> queued');
select is((select state from public.uir_mcdo_sends where uir_id = pg_temp.uir(33)), 'uncertain', 'recover: a stale dispatching mcdo attempt -> its row is uncertain');
select is((select phase from public.uir_mcdo_attempts where uir_id = pg_temp.uir(33)), 'abandoned', 'recover: ... and the attempt is abandoned');
select is((select phase from public.uir_mcdo_attempts where id = (select id from tatt)), 'abandoned', 'recover: a stale test attempt is abandoned');

-- ===== test attempts ===================================================================================================
select is((select id is not null from tatt), true, 'test begin: allowed with a test form that differs from the McDo form id');
select is((select target || '/' || actor::text from public.uir_mcdo_attempts where id = (select id from tatt)), 'test/a0000000-0000-4000-8000-000000000007', 'test begin: target test, actor recorded');
select is(public.mcdo_test_begin_attempt(pg_temp.uir(32), 'a0000000-0000-4000-8000-000000000007', '{}'::jsonb, 'ph', 'dh1', 'TESTFORM'), null, 'test begin refuses: test form id equals the McDo form id from env');
update public.mcdo_form_targets set form_id = 'TESTFORM' where target = 'mcdo';
select is(public.mcdo_test_begin_attempt(pg_temp.uir(32), 'a0000000-0000-4000-8000-000000000007', '{}'::jsonb, 'ph', 'dh1', null), null, 'test begin refuses: test form id equals the stored McDo target form id');
update public.mcdo_form_targets set form_id = null where target = 'mcdo';
update public.mcdo_form_targets set form_id = null where target = 'test';
select is(public.mcdo_test_begin_attempt(pg_temp.uir(32), 'a0000000-0000-4000-8000-000000000007', '{}'::jsonb, 'ph', 'dh1', 'MCDOFORM'), null, 'test begin refuses: test form id unset');
update public.mcdo_form_targets set form_id = 'TESTFORM' where target = 'test';

create temp table before_row as select state, input_rev from public.uir_mcdo_sends where uir_id = pg_temp.uir(32);
create temp table tatt2(id uuid);
insert into tatt2 select public.mcdo_test_begin_attempt(pg_temp.uir(32), 'a0000000-0000-4000-8000-000000000007', '{}'::jsonb, 'ph', 'dh1', 'MCDOFORM');
select is(public.mcdo_test_finish_attempt((select id from tatt2), 'sent', 201, '77'), true, 'test finish: applied');
select is((select phase || '/' || outcome || '/' || response_id from public.uir_mcdo_attempts where id = (select id from tatt2)), 'replied/sent/77', 'test finish: attempt resolved');
select is((select s.state = b.state and s.input_rev = b.input_rev from public.uir_mcdo_sends s, before_row b where s.uir_id = pg_temp.uir(32)), true, 'test sends never change the send row');
select is((select count(*)::int from public.mcdo_receipts where uir_id = pg_temp.uir(32)), 0, 'test sends never write a receipt');
select is(public.mcdo_test_finish_attempt((select id from tatt2), 'sent', 201, '77'), false, 'test finish: once only');
select is(public.mcdo_send_finish_attempt((select id from tatt2), 'sent', 201, '77'), false, 'finish_attempt does not accept a test attempt');
select is(public.mcdo_test_finish_attempt((select id from att where n = 21), 'sent', 201, '1'), false, 'test finish does not accept an mcdo attempt');

-- ===== apply_chain_decisions ===========================================================================================
select pg_temp.mkr(41); select pg_temp.mkr(42); select pg_temp.mkr(44);
select pg_temp.mkr(43);
update public.uir_mcdo_sends set state = 'sent', response_id = '4343' where uir_id = pg_temp.uir(43);
insert into public.mcdo_chain_dirty (chain_group, generation) values ('G', 77);
select is(public.mcdo_apply_chain_decisions('G', 77, jsonb_build_array(
  jsonb_build_object('uir_id', pg_temp.uir(41), 'expected_state', 'received', 'expected_input_rev', 1, 'to_state', 'queued',
                     'patch', jsonb_build_object('is_update', true, 'chain_first_uir_id', pg_temp.uir(43))),
  jsonb_build_object('uir_id', pg_temp.uir(42), 'expected_state', 'received', 'expected_input_rev', 1, 'to_state', 'skipped_repeat',
                     'patch', jsonb_build_object('repeat_of_uir_id', pg_temp.uir(43))),
  jsonb_build_object('uir_id', pg_temp.uir(43), 'expected_state', 'sent', 'expected_input_rev', 1, 'to_state', 'queued'),
  jsonb_build_object('uir_id', pg_temp.uir(44), 'expected_state', 'received', 'expected_input_rev', 99, 'to_state', 'queued'))),
  2, 'chain decisions: two fresh unlocked rows applied; the locked row and the stale input_rev are skipped');
select is((select state || '/' || chain_generation::text || '/' || is_update::text from public.uir_mcdo_sends where uir_id = pg_temp.uir(41)), 'queued/77/true', 'chain decisions: decision + generation stored');
select is((select state || '/' || repeat_of_uir_id::text from public.uir_mcdo_sends where uir_id = pg_temp.uir(42)), 'skipped_repeat/' || pg_temp.uir(43)::text, 'chain decisions: repeat link stored');
select is((select state from public.uir_mcdo_sends where uir_id = pg_temp.uir(43)), 'sent', 'chain decisions: a locked row is never touched');
select is((select state from public.uir_mcdo_sends where uir_id = pg_temp.uir(44)), 'received', 'chain decisions: stale input_rev leaves the row alone');
select is((select count(*)::int from public.mcdo_chain_dirty where chain_group = 'G'), 0, 'chain decisions: the marker at the applied generation is deleted');
insert into public.mcdo_chain_dirty (chain_group, generation) values ('H', 80);
select is(public.mcdo_apply_chain_decisions('H', 79, '[]'::jsonb), 0, 'chain decisions: nothing to apply');
select is((select count(*)::int from public.mcdo_chain_dirty where chain_group = 'H'), 1, 'chain decisions: a stale generation leaves the newer marker');
select throws_ok($$ select public.mcdo_apply_chain_decisions('H', 80, jsonb_build_array(jsonb_build_object('uir_id', pg_temp.uir(44), 'expected_state', 'received', 'expected_input_rev', 1, 'to_state', 'sent'))) $$,
                 null, null, 'chain decisions: cannot decide a locked target state');

-- ===== mcdo_transition =================================================================================================
select pg_temp.mkr(51); select pg_temp.mkr(52); select pg_temp.mkr(53);
update public.uir_mcdo_sends set state = 'uncertain' where uir_id = pg_temp.uir(52);
select pg_temp.go(54);
select is(public.mcdo_transition(pg_temp.uir(51), array['received'], 1, 'held', '{"hold_reasons":["no_store_link"],"held_checked_at":"2026-11-12T00:00:00Z"}'::jsonb,
                                 'a0000000-0000-4000-8000-000000000007', 'classifier', 'test'), true, 'transition: applied');
select is((select state || '/' || hold_reasons::text from public.uir_mcdo_sends where uir_id = pg_temp.uir(51)), 'held/{no_store_link}', 'transition: state and patch stored');
select is((select count(*)::int from public.uir_mcdo_send_events where uir_id = pg_temp.uir(51) and from_state = 'received' and to_state = 'held' and source = 'classifier'), 1, 'transition: one audit event');
select is(public.mcdo_transition(pg_temp.uir(51), array['held'], null, 'held', '{"held_checked_at":"2026-11-12T01:00:00Z"}'::jsonb, null, 'sweep', 'recheck'), true, 'transition: an unchanged hold re-check applies');
select is((select count(*)::int from public.uir_mcdo_send_events where uir_id = pg_temp.uir(51) and source = 'sweep'), 0, 'transition: an unchanged hold re-check writes no audit event');
select is(public.mcdo_transition(pg_temp.uir(51), array['held'], null, 'held', '{"hold_reasons":["store_incomplete"],"held_checked_at":"2026-11-12T02:00:00Z"}'::jsonb, null, 'sweep', 'reason changed'), true, 'transition: a changed hold applies');
select is((select count(*)::int from public.uir_mcdo_send_events where uir_id = pg_temp.uir(51) and source = 'sweep'), 1, 'transition: a changed hold reason is audited');
select is(public.mcdo_transition(pg_temp.uir(51), array['held'], null, 'held', '{"ai_type_asked_at":"2026-11-12T03:00:00Z"}'::jsonb, null, 'classifier', 'ai_type_asked'), true, 'transition: the ai_type_asked_at stamp applies');
select is((select ai_type_asked_at is not null from public.uir_mcdo_sends where uir_id = pg_temp.uir(51)), true, 'transition: ai_type_asked_at is stored');
select is((select count(*)::int from public.uir_mcdo_send_events where uir_id = pg_temp.uir(51) and source = 'classifier' and detail ->> 'reason' = 'ai_type_asked'), 1, 'transition: the ask stamp is audited once');
select is(public.mcdo_transition(pg_temp.uir(51), array['received'], null, 'queued', '{}'::jsonb, null, 'classifier', null), false, 'transition: wrong expected state -> false');
select is(public.mcdo_transition(pg_temp.uir(51), array['held'], 5, 'queued', '{}'::jsonb, null, 'classifier', null), false, 'transition: wrong expected input_rev -> false');
select is(public.mcdo_transition(pg_temp.uir(52), array['received'], null, 'queued', '{}'::jsonb, null, 'admin', null), false, 'transition: a locked row is refused when the expected states do not name it');
select is(public.mcdo_transition(pg_temp.uir(52), array['uncertain'], null, 'sent', '{"response_id":"7777"}'::jsonb, 'a0000000-0000-4000-8000-000000000007', 'admin', 'resolved by hand'), true, 'transition: a locked state named explicitly is allowed');
select is((select state || '/' || response_id from public.uir_mcdo_sends where uir_id = pg_temp.uir(52)), 'sent/7777', 'transition: admin resolution stored');
select is(public.mcdo_transition(pg_temp.uir(54), array['sending'], null, 'queued', '{}'::jsonb, null, 'admin', null), false, 'transition: a row with a dispatching attempt is never moved here');
select throws_ok($$ select public.mcdo_transition(pg_temp.uir(53), array['received'], null, 'queued', '{"input_rev":99}'::jsonb, null, 'admin', null) $$, null, null, 'transition: a patch key outside the allowlist raises');
select throws_ok($$ select public.mcdo_transition(pg_temp.uir(53), array['received'], null, 'bogus', '{}'::jsonb, null, 'admin', null) $$, null, null, 'transition: an unknown target state raises');
select throws_ok($$ select public.mcdo_transition(pg_temp.uir(53), array['received'], null, 'queued', '{}'::jsonb, null, 'nobody', null) $$, null, null, 'transition: an unknown event source raises');

-- ===== invalidate_mcdo_sends ===========================================================================================
select pg_temp.mkr(61); select pg_temp.mkr(62); select pg_temp.mkr(63);
update public.uir_mcdo_sends set state = 'queued', ai_tidy = 'applied', prepared_input_rev = input_rev, ai_type_asked_at = now() where uir_id in (pg_temp.uir(61), pg_temp.uir(62));
update public.uir_mcdo_sends set state = 'sent', response_id = '6363' where uir_id = pg_temp.uir(63);
select is(public.invalidate_mcdo_sends(array[pg_temp.uir(61), pg_temp.uir(63)], null, null, 'test'), 1, 'invalidate: counts only the unlocked row');
select is((select state || '/' || input_rev::text || '/' || coalesce(ai_tidy, 'null') from public.uir_mcdo_sends where uir_id = pg_temp.uir(61)), 'received/2/null', 'invalidate: back to received, input_rev + 1, AI state cleared');
select is((select ai_type_asked_at is null from public.uir_mcdo_sends where uir_id = pg_temp.uir(61)), true, 'invalidate: the ai_type_asked_at stamp is cleared with the AI state');
select is((select state || '/' || input_rev::text from public.uir_mcdo_sends where uir_id = pg_temp.uir(63)), 'sent/1', 'invalidate: a locked row is untouched');
select is((select state from public.uir_mcdo_sends where uir_id = pg_temp.uir(62)), 'queued', 'invalidate: rows outside the filter are untouched');
select is(public.invalidate_mcdo_sends(null, 'd0000000-0000-4000-8000-000000000001', 'Theft', 'test') >= 1, true, 'invalidate: filter by detachment and type');
select is((select state from public.uir_mcdo_sends where uir_id = pg_temp.uir(62)), 'received', 'invalidate: ... reaches the remaining queued row');

-- ===== mcdo_clear_duplicate ============================================================================================
select pg_temp.mkr(91); select pg_temp.mkr(92); select pg_temp.mkr(93); select pg_temp.mkr(94); select pg_temp.mkr(95); select pg_temp.mkr(96);
update public.uir_mcdo_sends set state = 'skipped_duplicate', duplicate_response_id = '9101' where uir_id = pg_temp.uir(91);
update public.uir_mcdo_sends set state = 'skipped_duplicate' where uir_id in (pg_temp.uir(92), pg_temp.uir(93), pg_temp.uir(94), pg_temp.uir(96));
update public.uir_mcdo_sends set state = 'queued' where uir_id = pg_temp.uir(95);
insert into public.mcdo_receipts (response_id, uir_id, source) values
  ('9101', pg_temp.uir(91), 'duplicate'), ('9102', pg_temp.uir(92), 'manual'), ('9103', pg_temp.uir(93), 'sent'),
  ('9104', pg_temp.uir(94), 'import_resolved'), ('9196', pg_temp.uir(96), 'duplicate');

select is(public.mcdo_clear_duplicate(pg_temp.uir(91), 1, 'a0000000-0000-4000-8000-000000000007', 'checked in McDo form', 'admin'), 'ok', 'clear_duplicate: a skipped_duplicate row with a duplicate receipt clears');
select is((select state || '/' || duplicate_cleared_by::text || '/' || coalesce(duplicate_response_id, 'null') from public.uir_mcdo_sends where uir_id = pg_temp.uir(91)),
          'received/a0000000-0000-4000-8000-000000000007/null', 'clear_duplicate: row is received, cleared_by recorded, duplicate response id dropped');
select is((select count(*)::int from public.mcdo_receipts where uir_id = pg_temp.uir(91)), 0, 'clear_duplicate: the duplicate receipt is removed');
select is((select detail->>'reason' || '/' || (detail->>'receipt_removed') || '/' || actor::text || '/' || source from public.uir_mcdo_send_events
           where uir_id = pg_temp.uir(91) and to_state = 'received' and from_state = 'skipped_duplicate'),
          'clear_duplicate: checked in McDo form/true/a0000000-0000-4000-8000-000000000007/admin', 'clear_duplicate: the event records who, why and the removal');
select is(current_setting('mcdo.clearing_duplicate', true), '', 'clear_duplicate: the delete flag is cleared again');

select is(public.mcdo_clear_duplicate(pg_temp.uir(92), 1, 'a0000000-0000-4000-8000-000000000007', 'x', 'admin'), 'receipt_not_duplicate', 'clear_duplicate: a manual receipt refuses');
select is(public.mcdo_clear_duplicate(pg_temp.uir(93), 1, 'a0000000-0000-4000-8000-000000000007', 'x', 'admin'), 'receipt_not_duplicate', 'clear_duplicate: a sent receipt refuses');
select is(public.mcdo_clear_duplicate(pg_temp.uir(94), 1, 'a0000000-0000-4000-8000-000000000007', 'x', 'admin'), 'receipt_not_duplicate', 'clear_duplicate: an import_resolved receipt refuses');
select is((select count(*)::int || '/' || min(state) from public.mcdo_receipts r join public.uir_mcdo_sends s using (uir_id) where r.uir_id in (pg_temp.uir(92), pg_temp.uir(93), pg_temp.uir(94))),
          '3/skipped_duplicate', 'clear_duplicate: a refusal changes nothing (receipts kept, rows still skipped_duplicate)');
select is((select count(*)::int from public.uir_mcdo_send_events where uir_id in (pg_temp.uir(92), pg_temp.uir(93), pg_temp.uir(94)) and to_state = 'received' and from_state = 'skipped_duplicate'),
          0, 'clear_duplicate: a refusal writes no event');

select is(public.mcdo_clear_duplicate(pg_temp.uir(95), 1, 'a0000000-0000-4000-8000-000000000007', 'x', 'admin'), 'stale', 'clear_duplicate: wrong state -> stale');
select is(public.mcdo_clear_duplicate(pg_temp.uir(96), 7, 'a0000000-0000-4000-8000-000000000007', 'x', 'admin'), 'stale', 'clear_duplicate: wrong input_rev -> stale');
select is((select count(*)::int from public.mcdo_receipts where uir_id = pg_temp.uir(96)), 1, 'clear_duplicate: ... and the receipt is kept');
select is(public.mcdo_clear_duplicate('b1000000-0000-4000-8000-0000000fffff', 1, 'a0000000-0000-4000-8000-000000000007', 'x', 'admin'), 'stale', 'clear_duplicate: unknown UIR -> stale');
-- a row with no receipt at all (receipt never written) still clears
update public.uir_mcdo_sends set state = 'skipped_duplicate' where uir_id = pg_temp.uir(95);
select is(public.mcdo_clear_duplicate(pg_temp.uir(95), 1, 'a0000000-0000-4000-8000-000000000007', 'x', 'admin'), 'ok', 'clear_duplicate: a skipped_duplicate row without a receipt clears');

-- receipts stay append-only everywhere else
select throws_ok($$ delete from public.mcdo_receipts where uir_id = 'b1000000-0000-4000-8000-000000000096' $$, 'P0001', 'mcdo_receipts is append-only', 'receipts: a direct delete of a duplicate receipt fails');
select throws_ok($$ delete from public.mcdo_receipts where uir_id = 'b1000000-0000-4000-8000-000000000092' $$, 'P0001', 'mcdo_receipts is append-only', 'receipts: a direct delete of a manual receipt fails');
select throws_ok($$ update public.mcdo_receipts set source = 'manual' where uir_id = 'b1000000-0000-4000-8000-000000000096' $$, 'P0001', 'mcdo_receipts is append-only', 'receipts: an update fails');
select set_config('mcdo.clearing_duplicate', pg_temp.uir(92)::text, true);
select throws_ok($$ delete from public.mcdo_receipts where uir_id = 'b1000000-0000-4000-8000-000000000092' $$, 'P0001', 'mcdo_receipts is append-only', 'receipts: the delete flag does not unlock a non-duplicate receipt');
select set_config('mcdo.clearing_duplicate', pg_temp.uir(92)::text, true);
select throws_ok($$ delete from public.mcdo_receipts where uir_id = 'b1000000-0000-4000-8000-000000000096' $$, 'P0001', 'mcdo_receipts is append-only', 'receipts: the flag for another UIR does not unlock a duplicate receipt');
select set_config('mcdo.clearing_duplicate', '', true);
set local role service_role;
select throws_ok($$ delete from public.mcdo_receipts where uir_id = 'b1000000-0000-4000-8000-000000000096' $$, '42501', null, 'receipts: service_role has no DELETE');
reset role;

-- ===== mcdo_resolve_uncertain_sent =====================================================================================
select pg_temp.mkr(101); select pg_temp.mkr(102); select pg_temp.mkr(104); select pg_temp.mkr(105); select pg_temp.mkr(106);
update public.uir_mcdo_sends set state = 'uncertain' where uir_id in (pg_temp.uir(101), pg_temp.uir(102), pg_temp.uir(104), pg_temp.uir(106));
insert into public.mcdo_receipts (response_id, uir_id, source) values ('10500', pg_temp.uir(105), 'sent'), ('10600', pg_temp.uir(106), 'manual');
update public.uir_mcdo_sends set state = 'sent', response_id = '10500' where uir_id = pg_temp.uir(105);

select is(public.mcdo_resolve_uncertain_sent(pg_temp.uir(101), 1, '10100', 'a0000000-0000-4000-8000-000000000007', 'admin'), 'ok', 'resolve_uncertain: uncertain -> sent');
select is((select state || '/' || response_id || '/' || (sent_at is not null)::text from public.uir_mcdo_sends where uir_id = pg_temp.uir(101)), 'sent/10100/true', 'resolve_uncertain: row carries response id and sent_at');
select is((select response_id || '/' || source from public.mcdo_receipts where uir_id = pg_temp.uir(101)), '10100/manual', 'resolve_uncertain: the manual receipt is written in the same call');
select is((select actor::text || '/' || source || '/' || (detail->>'reason') from public.uir_mcdo_send_events where uir_id = pg_temp.uir(101) and to_state = 'sent'),
          'a0000000-0000-4000-8000-000000000007/admin/uncertain_resolved_sent', 'resolve_uncertain: the event records the actor');

select is(public.mcdo_resolve_uncertain_sent(pg_temp.uir(102), 1, '10100', 'a0000000-0000-4000-8000-000000000007', 'admin'), 'response_in_use', 'resolve_uncertain: a response id held by another UIR receipt refuses');
select is(public.mcdo_resolve_uncertain_sent(pg_temp.uir(102), 1, '10500', 'a0000000-0000-4000-8000-000000000007', 'admin'), 'response_in_use', 'resolve_uncertain: ... also when it is only on another send row');
select is((select state from public.uir_mcdo_sends where uir_id = pg_temp.uir(102)) || '/' || (select count(*)::int from public.mcdo_receipts where uir_id = pg_temp.uir(102))::text,
          'uncertain/0', 'resolve_uncertain: a refusal leaves neither state nor receipt changed');
select is(public.mcdo_resolve_uncertain_sent(pg_temp.uir(102), 1, '12ab', 'a0000000-0000-4000-8000-000000000007', 'admin'), 'invalid_response_id', 'resolve_uncertain: a non-numeric id refuses');
select is(public.mcdo_resolve_uncertain_sent(pg_temp.uir(106), 1, '10699', 'a0000000-0000-4000-8000-000000000007', 'admin'), 'receipt_exists', 'resolve_uncertain: a UIR that already has a receipt refuses');
select is((select state from public.uir_mcdo_sends where uir_id = pg_temp.uir(106)) || '/' || (select response_id from public.mcdo_receipts where uir_id = pg_temp.uir(106)), 'uncertain/10600', 'resolve_uncertain: ... and nothing changed');
select is(public.mcdo_resolve_uncertain_sent(pg_temp.uir(104), 9, '10400', 'a0000000-0000-4000-8000-000000000007', 'admin'), 'stale', 'resolve_uncertain: wrong input_rev -> stale');
select is(public.mcdo_resolve_uncertain_sent(pg_temp.uir(105), 1, '10599', 'a0000000-0000-4000-8000-000000000007', 'admin'), 'stale', 'resolve_uncertain: wrong state (already sent) -> stale');
select is((select state || '/' || coalesce(response_id, 'null') from public.uir_mcdo_sends where uir_id = pg_temp.uir(104)) || '/' || (select count(*)::int from public.mcdo_receipts where uir_id = pg_temp.uir(104))::text,
          'uncertain/null/0', 'resolve_uncertain: a stale call changes nothing');
select is(public.mcdo_resolve_uncertain_sent(pg_temp.uir(104), 1, '10400', null, 'admin'), 'ok', 'resolve_uncertain: a null actor is allowed (audit lives in the app)');

-- ===== mcdo_resolve_uncertain_not_sent (the attempt compare and the requeue are one call) ==========================================
select pg_temp.mkr(107); select pg_temp.mkr(108); select pg_temp.mkr(109);
update public.uir_mcdo_sends set state = 'uncertain' where uir_id in (pg_temp.uir(107), pg_temp.uir(108), pg_temp.uir(109));
insert into public.uir_mcdo_attempts (id, uir_id, target, payload, payload_hash, definition_hash, phase, outcome, started_at) values
  ('b2000000-0000-4000-8000-000000000001', pg_temp.uir(107), 'mcdo', '{}', 'h', 'd', 'replied', 'uncertain', '2026-11-01 01:00+00'),
  ('b2000000-0000-4000-8000-000000000002', pg_temp.uir(107), 'mcdo', '{}', 'h', 'd', 'replied', 'uncertain', '2026-11-02 01:00+00'),
  ('b2000000-0000-4000-8000-000000000003', pg_temp.uir(107), 'test', '{}', 'h', 'd', 'replied', 'sent',      '2026-11-03 01:00+00');
insert into public.uir_mcdo_attempts (id, uir_id, target, payload, payload_hash, definition_hash, phase) values
  ('b2000000-0000-4000-8000-000000000009', pg_temp.uir(109), 'mcdo', '{}', 'h', 'd', 'dispatching');

select is(public.mcdo_resolve_uncertain_not_sent(pg_temp.uir(107), 1, true, 'b2000000-0000-4000-8000-000000000001', 'a0000000-0000-4000-8000-000000000007', 'admin'), 'stale', 'not_sent: an attempt that is no longer the latest real one -> stale');
select is((select state from public.uir_mcdo_sends where uir_id = pg_temp.uir(107)) || '/' || (select count(*)::int from public.uir_mcdo_send_events where uir_id = pg_temp.uir(107) and from_state = 'uncertain' and to_state = 'received')::text,
          'uncertain/0', 'not_sent: ... and nothing changed, no event');
select is(public.mcdo_resolve_uncertain_not_sent(pg_temp.uir(107), 9, true, 'b2000000-0000-4000-8000-000000000002', null, 'admin'), 'stale', 'not_sent: wrong input_rev -> stale');
select is(public.mcdo_resolve_uncertain_not_sent(pg_temp.uir(109), 1, false, null, null, 'admin'), 'stale', 'not_sent: an attempt in flight -> stale');
select is(public.mcdo_resolve_uncertain_not_sent(pg_temp.uir(105), 1, false, null, null, 'admin'), 'stale', 'not_sent: a row that is not uncertain -> stale');
select is(public.mcdo_resolve_uncertain_not_sent(pg_temp.uir(107), 1, true, 'b2000000-0000-4000-8000-000000000002', 'a0000000-0000-4000-8000-000000000007', 'admin'), 'ok', 'not_sent: the latest real attempt (a test send is ignored) -> ok');
select is((select state || '/' || (claim_id is null)::text || '/' || (next_attempt_at is null)::text from public.uir_mcdo_sends where uir_id = pg_temp.uir(107)), 'received/true/true', 'not_sent: back to received with the claim cleared');
select is((select actor::text || '/' || source || '/' || (detail->>'reason') from public.uir_mcdo_send_events where uir_id = pg_temp.uir(107) and from_state = 'uncertain' and to_state = 'received'),
          'a0000000-0000-4000-8000-000000000007/admin/uncertain_not_sent', 'not_sent: the event records the actor and the reason');
select is(public.mcdo_resolve_uncertain_not_sent(pg_temp.uir(108), 1, false, null, null, 'admin'), 'ok', 'not_sent: check_attempt = false skips the compare (the detail sheet); a null actor is allowed');
-- "the admin saw no attempt" (check, expected null) is not the same as "did not check": an attempt that landed since makes it stale
select pg_temp.mkr(110); select pg_temp.mkr(111);
update public.uir_mcdo_sends set state = 'uncertain' where uir_id in (pg_temp.uir(110), pg_temp.uir(111));
insert into public.uir_mcdo_attempts (id, uir_id, target, payload, payload_hash, definition_hash, phase, outcome, started_at) values
  ('b2000000-0000-4000-8000-000000000010', pg_temp.uir(110), 'mcdo', '{}', 'h', 'd', 'replied', 'uncertain', '2026-11-01 01:00+00');
select is(public.mcdo_resolve_uncertain_not_sent(pg_temp.uir(110), 1, true, null, null, 'admin'), 'stale', 'not_sent: expected attempt null (none seen) but one exists now -> stale');
select is(public.mcdo_resolve_uncertain_not_sent(pg_temp.uir(111), 1, true, null, null, 'admin'), 'ok', 'not_sent: expected attempt null and still none -> ok');

-- ===== reconcile ========================================================================================================
select pg_temp.mkr(71); select pg_temp.mkr(72); select pg_temp.mkr(73);
update public.uir_mcdo_sends set state = 'sent', response_id = '7373' where uir_id = pg_temp.uir(73);
delete from public.uir_mcdo_sends where uir_id = pg_temp.uir(71);
alter table public.guard_uirs disable trigger trg_mcdo_send_sync;
alter table public.guard_uirs disable trigger trg_mcdo_send_sync_ins;
alter table public.guard_uirs disable trigger trg_mcdo_send_sync_upd;
update public.guard_uirs set review_status = 'rejected' where id in (pg_temp.uir(72), pg_temp.uir(73));
alter table public.guard_uirs enable trigger trg_mcdo_send_sync;
alter table public.guard_uirs enable trigger trg_mcdo_send_sync_ins;
alter table public.guard_uirs enable trigger trg_mcdo_send_sync_upd;
update public.mcdo_form_settings set mcdo_client_id = 'c0000000-0000-4000-8000-000000000002';
create temp table rec as select public.mcdo_reconcile() as r;
select is((select state from public.uir_mcdo_sends where uir_id = pg_temp.uir(71)), 'received', 'reconcile: a deleted send row is re-created');
select is((select state from public.uir_mcdo_sends where uir_id = pg_temp.uir(72)), 'not_eligible', 'reconcile: an unlocked row whose UIR is no longer eligible -> not_eligible');
select is((select state || '/' || ineligible_after_send::text from public.uir_mcdo_sends where uir_id = pg_temp.uir(73)), 'sent/true', 'reconcile: a locked row is only flagged ineligible_after_send');
select is((select mcdo_client_id from public.mcdo_form_settings), 'c0000000-0000-4000-8000-000000000001'::uuid, 'reconcile: mcdo_client_id is re-resolved by client name');
select is((select (r->>'inserted')::int >= 1 and (r->>'client_changed')::boolean from rec), true, 'reconcile: returns counts');
create temp table rec2 as select public.mcdo_reconcile() as r;
select is((select (r->>'inserted')::int + (r->>'to_not_eligible')::int + (r->>'to_received')::int + (r->>'flagged_locked')::int from rec2), 0, 'reconcile: a second run finds nothing to repair');
-- a NULL client_id is repaired to not_eligible (the filters must treat NULL as "not eligible", not as unknown)
select pg_temp.mkr(74);
alter table public.guard_uirs disable trigger trg_mcdo_send_sync;
alter table public.guard_uirs disable trigger trg_mcdo_send_sync_ins;
alter table public.guard_uirs disable trigger trg_mcdo_send_sync_upd;
alter table public.guard_uirs disable trigger trg_guard_uirs_client_id;
update public.guard_uirs set client_id = null where id = pg_temp.uir(74);
alter table public.guard_uirs enable trigger trg_guard_uirs_client_id;
alter table public.guard_uirs enable trigger trg_mcdo_send_sync;
alter table public.guard_uirs enable trigger trg_mcdo_send_sync_ins;
alter table public.guard_uirs enable trigger trg_mcdo_send_sync_upd;
select is((select state from public.uir_mcdo_sends where uir_id = pg_temp.uir(74)), 'received', 'reconcile: (setup) the row of a clientless UIR is still received');
select public.mcdo_reconcile();
select is((select state from public.uir_mcdo_sends where uir_id = pg_temp.uir(74)), 'not_eligible', 'reconcile: a UIR with a NULL client_id -> not_eligible');

-- ===== slice 2: row mapping version, pre-send outcomes, stashed responses ===============================================
-- begin: the ROW's mapping_version (set at classify) must equal the settings' version
select pg_temp.base();
select pg_temp.mk(201);
update public.uir_mcdo_sends set mapping_version = 0 where uir_id = pg_temp.uir(201);
select is(pg_temp.b(pg_temp.uir(201)), null, 'begin refuses: the row was classified under an older mapping version');
update public.uir_mcdo_sends set mapping_version = null where uir_id = pg_temp.uir(201);
select is(pg_temp.b(pg_temp.uir(201)), null, 'begin refuses: the row has no mapping version');
update public.uir_mcdo_sends set mapping_version = 1 where uir_id = pg_temp.uir(201);
select isnt(pg_temp.b(pg_temp.uir(201)), null, 'begin: (control) the same row passes once its mapping version matches');

-- finish: proven pre-send failures and a closed form re-queue the row and change no counter
create temp table att2(n int primary key, id uuid);
insert into att2 select n, pg_temp.go(n) from generate_series(202, 205) n;
update public.mcdo_form_settings set consecutive_failures = 2, consecutive_uncertain = 1;
select is(public.mcdo_send_finish_attempt((select id from att2 where n = 202), 'network_presend', null, null, now() + interval '3 minutes'), true, 'finish network_presend: applied');
select is((select state || '/' || (next_attempt_at > now() + interval '2 minutes')::text || '/' || coalesce(claim_id::text, 'null') from public.uir_mcdo_sends where uir_id = pg_temp.uir(202)),
          'queued/true/null', 'finish network_presend: row queued with the retry time, claim released');
select is((select phase || '/' || outcome from public.uir_mcdo_attempts where id = (select id from att2 where n = 202)), 'replied/network_presend', 'finish network_presend: the attempt records the real outcome');
select is(public.mcdo_send_finish_attempt((select id from att2 where n = 203), 'form_closed', 403, null, now() + interval '10 minutes'), true, 'finish form_closed: applied');
select is((select state || '/' || (next_attempt_at > now() + interval '9 minutes')::text from public.uir_mcdo_sends where uir_id = pg_temp.uir(203)), 'queued/true', 'finish form_closed: row queued with the retry time');
select is((select phase || '/' || outcome || '/' || http_status::text from public.uir_mcdo_attempts where id = (select id from att2 where n = 203)), 'replied/form_closed/403', 'finish form_closed: the attempt records the real outcome');
select is((select consecutive_failures::text || '/' || consecutive_uncertain::text from public.mcdo_form_settings), '2/1', 'finish network_presend / form_closed: neither counter moved');
select throws_ok($$ select public.mcdo_send_finish_attempt((select id from att2 where n = 204), 'network_error', null, null) $$, null, null, 'finish: an unknown outcome still raises');

-- stash: only on a still-dispatching mcdo attempt, only the response columns
select is(public.mcdo_send_stash_response((select id from att2 where n = 204), '20400', 200), true, 'stash: recorded on a dispatching mcdo attempt');
select is((select phase || '/' || response_id || '/' || http_status::text || '/' || coalesce(outcome, 'null') from public.uir_mcdo_attempts where id = (select id from att2 where n = 204)),
          'dispatching/20400/200/null', 'stash: the attempt stays dispatching with the id and status');
select is((select state from public.uir_mcdo_sends where uir_id = pg_temp.uir(204)), 'sending', 'stash: the row is untouched');
select is(public.mcdo_send_stash_response((select id from att2 where n = 204), '20499', 200), false, 'stash: a stashed id is never replaced');
select throws_ok($$ select public.mcdo_send_stash_response((select id from att2 where n = 205), '', 200) $$, null, null, 'stash: an empty response id raises');
select is(public.mcdo_send_stash_response((select id from att where n = 21), '1', 200), false, 'stash: refused on a replied attempt');
select is(public.mcdo_send_stash_response((select id from tatt2), '1', 200), false, 'stash: refused on a test attempt');
select is(public.mcdo_send_stash_response('00000000-0000-4000-8000-0000000000ff', '1', 200), false, 'stash: unknown attempt -> false');
select pg_temp.go(206);
update public.uir_mcdo_attempts set phase = 'abandoned', finished_at = now() where uir_id = pg_temp.uir(206);
select is(public.mcdo_send_stash_response((select id from public.uir_mcdo_attempts where uir_id = pg_temp.uir(206)), '20600', 200), false, 'stash: refused on an abandoned attempt');
select throws_ok($$ update public.uir_mcdo_attempts set payload_hash = 'tampered' where id = (select id from att2 where n = 205) $$, null, null, 'attempts: a dispatching attempt''s payload is still immutable');
select throws_ok($$ update public.uir_mcdo_attempts set response_id = '1', outcome = 'sent' where id = (select id from att2 where n = 205) $$, null, null, 'attempts: a dispatching attempt cannot take an outcome without leaving dispatching');
select throws_ok($$ update public.uir_mcdo_attempts set response_id = 'other' where id = (select id from att2 where n = 204) $$, null, null, 'attempts: a stashed response id cannot be changed');
select throws_ok($$ update public.uir_mcdo_attempts set response_id = '1', finished_at = now() where id = (select id from att2 where n = 205) $$, null, null, 'attempts: the stash may not touch finished_at');

-- recover: a stale attempt with a stashed response id is a sent row; without one it stays uncertain
select pg_temp.go(207);
select public.mcdo_send_stash_response((select id from public.uir_mcdo_attempts where uir_id = pg_temp.uir(207)), '20700', 200);
select pg_temp.go(208);
update public.mcdo_form_settings set consecutive_failures = 2, consecutive_uncertain = 1;
select cmp_ok(public.mcdo_send_recover(-1), '>=', 2, 'recover (stash): resolved the stale attempts');
select is((select state || '/' || response_id || '/' || (sent_attempt_id is not null)::text || '/' || (sent_at is not null)::text from public.uir_mcdo_sends where uir_id = pg_temp.uir(207)),
          'sent/20700/true/true', 'recover (stash): a stashed response id -> the row is sent');
select is((select phase || '/' || outcome || '/' || response_id from public.uir_mcdo_attempts where uir_id = pg_temp.uir(207)), 'replied/sent/20700', 'recover (stash): the attempt is replied/sent');
select is((select source from public.mcdo_receipts where uir_id = pg_temp.uir(207) and response_id = '20700'), 'sent', 'recover (stash): a receipt was written');
select is((select consecutive_failures::text || '/' || consecutive_uncertain::text from public.mcdo_form_settings), '0/0', 'recover (stash): counters reset like finish');
select is((select state from public.uir_mcdo_sends where uir_id = pg_temp.uir(208)), 'uncertain', 'recover (no stash): the row is uncertain');
select is((select phase from public.uir_mcdo_attempts where uir_id = pg_temp.uir(208)), 'abandoned', 'recover (no stash): the attempt is abandoned');
select is((select count(*)::int from public.mcdo_receipts where uir_id = pg_temp.uir(208)), 0, 'recover (no stash): no receipt');

-- recover: a stashed response id that is already another UIR's must not break the sweep (it parks that one row)
select pg_temp.go(209);
select public.mcdo_send_stash_response((select id from public.uir_mcdo_attempts where uir_id = pg_temp.uir(209)), '20900', 200);
select pg_temp.mkr(210);
update public.uir_mcdo_sends set state = 'uncertain' where uir_id = pg_temp.uir(210);
select is(public.mcdo_resolve_uncertain_sent(pg_temp.uir(210), null, '20900', null, 'admin'), 'ok', 'recover (conflict): (setup) another UIR holds response id 20900');
select lives_ok($$ select public.mcdo_send_recover(-1) $$, 'recover (conflict): the sweep does not throw');
select is((select state || '/' || last_error_code from public.uir_mcdo_sends where uir_id = pg_temp.uir(209)), 'uncertain/response_id_conflict', 'recover (conflict): the row is parked as uncertain with its own error code');
select is((select phase from public.uir_mcdo_attempts where uir_id = pg_temp.uir(209)), 'abandoned', 'recover (conflict): the attempt is abandoned, so the next run does not retry it');
select is((select count(*)::int from public.mcdo_receipts where uir_id = pg_temp.uir(209)), 0, 'recover (conflict): no receipt for the parked row');
select is((select state || '/' || response_id from public.uir_mcdo_sends where uir_id = pg_temp.uir(210)), 'sent/20900', 'recover (conflict): the other UIR keeps its response id');

-- pre-send network failures only grow the backoff streak; any other reply from the form resets it
update public.mcdo_form_settings set consecutive_presend = 2;
select pg_temp.go(211);
select public.mcdo_send_finish_attempt((select id from public.uir_mcdo_attempts where uir_id = pg_temp.uir(211)), 'network_presend', null, null);
select is((select consecutive_presend::text || '/' || consecutive_failures::text from public.mcdo_form_settings), '3/0', 'finish network_presend: the pre-send streak grows and no failure is counted');
select pg_temp.go(212);
select public.mcdo_send_finish_attempt((select id from public.uir_mcdo_attempts where uir_id = pg_temp.uir(212)), 'rejected', 400, null);
select is((select consecutive_presend from public.mcdo_form_settings), 0, 'finish rejected: the pre-send streak resets');

-- ===== mcdo_import_apply_match (atomic workbook-import match) ============================================================
insert into public.mcdo_form_imports (id, filename, status) values
  ('f0000000-0000-4000-8000-000000000001', 'pgtap-import-1.xlsx', 'finished'),
  ('f0000000-0000-4000-8000-000000000002', 'pgtap-import-0.xlsx', 'confirmed');
select pg_temp.mkq(301, '2026-11-01'); select pg_temp.mkq(302, '2026-11-01'); select pg_temp.mkq(303, '2026-11-01'); select pg_temp.mkq(304, '2026-11-01');
select pg_temp.mkq(305, '2026-11-01'); select pg_temp.mkq(306, '2026-11-01'); select pg_temp.mkq(307, '2026-11-01'); select pg_temp.mkq(308, '2026-11-01');
select pg_temp.mkq(309, '2026-11-01'); select pg_temp.mkq(310, '2026-11-01'); select pg_temp.mkq(311, '2026-11-01');
update public.uir_mcdo_sends set chain_group = 'pgtap-import-chain' where uir_id = pg_temp.uir(301);
update public.uir_mcdo_sends set state = 'uncertain' where uir_id = pg_temp.uir(302);
-- 305: its response id belongs to another UIR's receipt; 306: already has a receipt; 307: sent (locked); 308: skipped_duplicate (locked)
insert into public.mcdo_receipts (response_id, uir_id, source) values ('30500', pg_temp.uir(311), 'sent'), ('30699', pg_temp.uir(306), 'manual');
update public.uir_mcdo_sends set state = 'sent', response_id = '30700', sent_at = now() where uir_id = pg_temp.uir(307);
update public.uir_mcdo_sends set state = 'skipped_duplicate', duplicate_response_id = '30800' where uir_id = pg_temp.uir(308);
insert into public.mcdo_form_import_rows (import_id, response_id, store_number, agency, linked_uir_id, link_kind) values
  ('f0000000-0000-4000-8000-000000000001', '30100', '101', 'EAGLEWATCH', null, null),
  ('f0000000-0000-4000-8000-000000000001', '30200', '102', 'EAGLEWATCH', null, null),
  ('f0000000-0000-4000-8000-000000000001', '30300', '103', 'EAGLEWATCH', null, null),
  ('f0000000-0000-4000-8000-000000000001', '30400', '104', 'EAGLEWATCH', null, null),
  ('f0000000-0000-4000-8000-000000000001', '30500', '105', 'EAGLEWATCH', null, null),
  ('f0000000-0000-4000-8000-000000000001', '30600', '106', 'EAGLEWATCH', null, null),
  ('f0000000-0000-4000-8000-000000000001', '30700', '107', 'EAGLEWATCH', null, null),
  ('f0000000-0000-4000-8000-000000000001', '30900', '109', 'EAGLEWATCH', null, null),
  ('f0000000-0000-4000-8000-000000000002', '30900', '109', 'EAGLEWATCH', pg_temp.uir(311), 'duplicate');

-- unlocked row -> skipped_duplicate, receipt, link, chain mark and event land together
select is(public.mcdo_import_apply_match(pg_temp.uir(301), 'queued', 1, '30100', 'f0000000-0000-4000-8000-000000000001', 'a0000000-0000-4000-8000-000000000007', 'import'), 'ok', 'import match: an unlocked row is applied');
select is((select state || '/' || duplicate_response_id from public.uir_mcdo_sends where uir_id = pg_temp.uir(301)), 'skipped_duplicate/30100', 'import match: the unlocked row is skipped_duplicate with the duplicate response id');
select is((select response_id || '/' || source from public.mcdo_receipts where uir_id = pg_temp.uir(301)), '30100/duplicate', 'import match: the duplicate receipt is written in the same call');
select is((select linked_uir_id::text || '/' || link_kind from public.mcdo_form_import_rows where import_id = 'f0000000-0000-4000-8000-000000000001' and response_id = '30100'),
          pg_temp.uir(301)::text || '/duplicate', 'import match: the import row is linked in the same call');
select is((select count(*)::int from public.mcdo_chain_dirty where chain_group = 'pgtap-import-chain'), 1, 'import match: the chain group is dirtied');
select is((select from_state || '>' || to_state || '/' || actor::text || '/' || source || '/' || (detail->>'reason') from public.uir_mcdo_send_events where uir_id = pg_temp.uir(301) and source = 'import'),
          'queued>skipped_duplicate/a0000000-0000-4000-8000-000000000007/import/duplicate', 'import match: the event records the actor, source and reason');

-- uncertain -> sent with an import_resolved receipt
select is(public.mcdo_import_apply_match(pg_temp.uir(302), 'uncertain', 1, '30200', 'f0000000-0000-4000-8000-000000000001', 'a0000000-0000-4000-8000-000000000007', 'import'), 'ok', 'import match: an uncertain row is applied');
select is((select state || '/' || response_id || '/' || (sent_at is not null)::text from public.uir_mcdo_sends where uir_id = pg_temp.uir(302)), 'sent/30200/true', 'import match: the uncertain row is sent with its response id and sent_at');
select is((select response_id || '/' || source from public.mcdo_receipts where uir_id = pg_temp.uir(302)), '30200/import_resolved', 'import match: the import_resolved receipt is written in the same call');
select is((select link_kind from public.mcdo_form_import_rows where import_id = 'f0000000-0000-4000-8000-000000000001' and response_id = '30200' and linked_uir_id = pg_temp.uir(302)), 'import_resolved', 'import match: the uncertain row''s import row is linked');

-- stale: wrong expected state / wrong input_rev -> nothing changes
select is(public.mcdo_import_apply_match(pg_temp.uir(303), 'held', 1, '30300', 'f0000000-0000-4000-8000-000000000001', 'a0000000-0000-4000-8000-000000000007', 'import'), 'stale', 'import match: a row not in the expected state is stale');
-- a row with a dispatching attempt is locked even in an unlocked state: stale, nothing written
select pg_temp.mkq(312, '2026-11-01');
insert into public.uir_mcdo_attempts (uir_id, target, claim_id, payload, payload_hash, definition_hash, phase)
values (pg_temp.uir(312), 'mcdo', 'c1a10000-0000-4000-8000-000000000001', '{}'::jsonb, 'h', 'd', 'dispatching');
select is(public.mcdo_import_apply_match(pg_temp.uir(312), 'queued', 1, '31200', 'f0000000-0000-4000-8000-000000000001', 'a0000000-0000-4000-8000-000000000007', 'import'), 'stale', 'import match: a row with a dispatching attempt is stale');
select is((select state from public.uir_mcdo_sends where uir_id = pg_temp.uir(312)) || '/' || (select count(*) from public.mcdo_receipts where uir_id = pg_temp.uir(312)), 'queued/0', 'import match: and nothing was written for it');
select is(public.mcdo_import_apply_match(pg_temp.uir(304), 'queued', 9, '30400', 'f0000000-0000-4000-8000-000000000001', 'a0000000-0000-4000-8000-000000000007', 'import'), 'stale', 'import match: a wrong input_rev is stale');
select is((select string_agg(state, ',' order by uir_id) from public.uir_mcdo_sends where uir_id in (pg_temp.uir(303), pg_temp.uir(304)))
          || '/' || (select count(*)::text from public.mcdo_receipts where uir_id in (pg_temp.uir(303), pg_temp.uir(304)))
          || '/' || (select count(*)::text from public.mcdo_form_import_rows where response_id in ('30300', '30400') and linked_uir_id is not null),
          'queued,queued/0/0', 'import match: a stale call changes nothing (state, receipt, link)');

-- refusals: response in use / receipt exists -> nothing changes
select is(public.mcdo_import_apply_match(pg_temp.uir(305), 'queued', 1, '30500', 'f0000000-0000-4000-8000-000000000001', 'a0000000-0000-4000-8000-000000000007', 'import'), 'response_in_use', 'import match: a response id held by another UIR''s receipt refuses');
select is(public.mcdo_import_apply_match(pg_temp.uir(309), 'queued', 1, '30900', 'f0000000-0000-4000-8000-000000000001', 'a0000000-0000-4000-8000-000000000007', 'import'), 'response_in_use', 'import match: a response id already linked by an import row refuses');
select is(public.mcdo_import_apply_match(pg_temp.uir(306), 'queued', 1, '30600', 'f0000000-0000-4000-8000-000000000001', 'a0000000-0000-4000-8000-000000000007', 'import'), 'receipt_exists', 'import match: a UIR that already has a receipt refuses');
select is((select string_agg(state, ',' order by uir_id) from public.uir_mcdo_sends where uir_id in (pg_temp.uir(305), pg_temp.uir(306), pg_temp.uir(309)))
          || '/' || (select count(*)::text from public.mcdo_receipts where uir_id in (pg_temp.uir(305), pg_temp.uir(309)))
          || '/' || (select response_id from public.mcdo_receipts where uir_id = pg_temp.uir(306)),
          'queued,queued,queued/0/30699', 'import match: a refusal changes nothing');

-- locked rows are never touched
select is(public.mcdo_import_apply_match(pg_temp.uir(307), 'queued', 1, '30700', 'f0000000-0000-4000-8000-000000000001', 'a0000000-0000-4000-8000-000000000007', 'import'), 'stale', 'import match: a sent row read as queued is stale');
select is(public.mcdo_import_apply_match(pg_temp.uir(307), 'sent', 1, '30700', 'f0000000-0000-4000-8000-000000000001', 'a0000000-0000-4000-8000-000000000007', 'import'), 'stale', 'import match: a locked sent state is never a valid expected state');
select is(public.mcdo_import_apply_match(pg_temp.uir(308), 'skipped_duplicate', 1, '30800', 'f0000000-0000-4000-8000-000000000001', 'a0000000-0000-4000-8000-000000000007', 'import'), 'stale', 'import match: a skipped_duplicate row is never touched');
select is((select state || '/' || response_id from public.uir_mcdo_sends where uir_id = pg_temp.uir(307)) || '/' || (select count(*)::text from public.mcdo_receipts where uir_id in (pg_temp.uir(307), pg_temp.uir(308))),
          'sent/30700/0', 'import match: the locked rows are untouched (no receipt, same response id)');

-- an import row that does not exist refuses; a second call on an applied row is stale; refusals wrote no import event
select is(public.mcdo_import_apply_match(pg_temp.uir(310), 'queued', 1, '31000', 'f0000000-0000-4000-8000-000000000001', 'a0000000-0000-4000-8000-000000000007', 'import'), 'unknown_import_row', 'import match: no import row for the response -> refuses, row unchanged');
select is(public.mcdo_import_apply_match(pg_temp.uir(301), 'queued', 1, '30100', 'f0000000-0000-4000-8000-000000000001', 'a0000000-0000-4000-8000-000000000007', 'import'), 'stale', 'import match: applying the same match twice is stale the second time');
select is((select count(*)::int from public.uir_mcdo_send_events where source = 'import' and uir_id in (select uir_id from public.uir_mcdo_sends where uir_id between pg_temp.uir(303) and pg_temp.uir(311))), 0,
          'import match: stale calls and refusals write no event');

-- the deferred-suggestion query (load.ts deferredTypeSends) has its partial index: held rows never asked, oldest first
select has_index('public', 'uir_mcdo_sends', 'uir_mcdo_sends_deferred_type_idx', array['created_at', 'uir_id'], 'uir_mcdo_sends has the deferred-type partial index on (created_at, uir_id)');
select is((select pg_get_expr(i.indpred, i.indrelid) from pg_index i where i.indexrelid = 'public.uir_mcdo_sends_deferred_type_idx'::regclass),
          '((state = ''held''::text) AND (ai_type_asked_at IS NULL))', 'the deferred-type index covers only held rows that were never asked');

-- ===== franchise (20261226100000): the recon trigger, mcdo_transition('skipped_franchise'), mcdo_change_classification =============
-- D3 is a McDo post of its own, so resetting it never touches the rows the blocks above leave on D1.
insert into public.detachments (id, name, area, city, client_id, start_date) values
  ('d0000000-0000-4000-8000-000000000003', 'pgTAP McDo D3 (franchise)', 'NCR', 'Pgtap City', 'c0000000-0000-4000-8000-000000000001', '2025-01-01'),
  ('d0000000-0000-4000-8000-000000000004', 'pgTAP McDo D4 (classify)',  'NCR', 'Pgtap City', 'c0000000-0000-4000-8000-000000000001', '2025-01-01'),
  ('d0000000-0000-4000-8000-000000000005', 'pgTAP McDo D5 (deleted)',   'NCR', 'Pgtap City', 'c0000000-0000-4000-8000-000000000001', '2025-01-01');
create function pg_temp.mk3(n int, p_det text default 'd0000000-0000-4000-8000-000000000003') returns uuid language plpgsql as $$
declare v uuid := ('b1000000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid;
begin
  insert into public.guard_uirs (id, guard_id, submitted_by, detachment_id, review_status, incident_date, incident_type, risk_category, what_text)
  values (v, 'e0000000-0000-4000-8000-000000000002', 'a0000000-0000-4000-8000-000000000004', p_det::uuid, 'approved', '2026-11-01 02:00+00', 'Theft', 'blue', 'synthetic ' || n);
  return v;
end $$;
create function pg_temp.st(n int) returns text language sql as $$ select state from public.uir_mcdo_sends where uir_id = pg_temp.uir(n) $$;
select pg_temp.base();
select pg_temp.mk3(701); select pg_temp.mk3(702); select pg_temp.mk3(703); select pg_temp.mk3(704); select pg_temp.mk3(705);
update public.uir_mcdo_sends set state = 'queued', ai_tidy = 'applied', prepared_input_rev = input_rev where uir_id = pg_temp.uir(701);
update public.uir_mcdo_sends set state = 'held', hold_reasons = '{no_store_link}' where uir_id = pg_temp.uir(702);
update public.uir_mcdo_sends set state = 'sent', response_id = '70300' where uir_id = pg_temp.uir(703);
update public.uir_mcdo_sends set state = 'uncertain' where uir_id = pg_temp.uir(704);
select pg_temp.base();
update public.uir_mcdo_sends set state = 'sending', claim_id = 'c1a10000-0000-4000-8000-000000000001', claimed_at = now(), store_hash = 'sh1', mapping_version = 1 where uir_id = pg_temp.uir(705);
select isnt(pg_temp.b(pg_temp.uir(705)), null, 'franchise fixture: row 705 has a dispatching attempt (the sender is mid-POST)');

-- (a) inserting the franchise row resets the post's queued / held reports with no separate call; (d) sent, uncertain and a dispatching row are untouched
insert into public.mcdo_detachment_recon (detachment_id, classification) values ('d0000000-0000-4000-8000-000000000003', 'franchise');
select is(pg_temp.st(701) || '/' || pg_temp.st(702), 'received/received',
  'franchise insert: the post''s queued and held reports are back to received with no separate call (failure caught: classified franchise but never reset, so they still send)');
select is((select ai_tidy is null and prepared_input_rev is null and hold_reasons = '{}' from public.uir_mcdo_sends where uir_id = pg_temp.uir(701)), true, 'franchise insert: the reset clears the AI and hold state like every other invalidation');
select is(pg_temp.st(703) || '/' || pg_temp.st(704) || '/' || pg_temp.st(705), 'sent/uncertain/sending',
  'franchise insert: a sent, an uncertain and a dispatching report keep their state (failure caught: the franchise decision rewrites history or a live POST)');
select is((select count(*)::int from public.uir_mcdo_attempts where uir_id = pg_temp.uir(705) and phase = 'dispatching'), 1, 'franchise insert: the dispatching attempt is intact');

-- (b) deleting it, and moving franchise -> roving, reset skipped_franchise reports to received
update public.uir_mcdo_sends set state = 'skipped_franchise' where uir_id in (pg_temp.uir(701), pg_temp.uir(702));
delete from public.mcdo_detachment_recon where detachment_id = 'd0000000-0000-4000-8000-000000000003';
select is(pg_temp.st(701) || '/' || pg_temp.st(702), 'received/received', 'franchise delete: skipped_franchise reports are back to received (failure caught: a post returned to the queue keeps its reports skipped)');
insert into public.mcdo_detachment_recon (detachment_id, classification) values ('d0000000-0000-4000-8000-000000000003', 'franchise');
update public.uir_mcdo_sends set state = 'skipped_franchise' where uir_id in (pg_temp.uir(701), pg_temp.uir(702));
update public.mcdo_detachment_recon set classification = 'roving' where detachment_id = 'd0000000-0000-4000-8000-000000000003';
select is(pg_temp.st(701) || '/' || pg_temp.st(702), 'received/received', 'franchise -> roving: skipped_franchise reports are back to received');

-- (c) saves that do not change the decision reset nothing: a roving note edit, a roving -> roving update, and franchise -> franchise
update public.uir_mcdo_sends set state = 'queued', ai_tidy = 'applied' where uir_id = pg_temp.uir(701);
update public.mcdo_detachment_recon set note = 'edited' where detachment_id = 'd0000000-0000-4000-8000-000000000003';
update public.mcdo_detachment_recon set classification = 'roving', note = 'edited again' where detachment_id = 'd0000000-0000-4000-8000-000000000003';
select is((select state || '/' || ai_tidy from public.uir_mcdo_sends where uir_id = pg_temp.uir(701)), 'queued/applied',
  'a roving row''s note or an unchanged classification resets nothing (failure caught: unrelated saves wiping AI and retry state)');
update public.mcdo_detachment_recon set classification = 'franchise' where detachment_id = 'd0000000-0000-4000-8000-000000000003';   -- roving -> franchise: resets
select is(pg_temp.st(701), 'received', 'roving -> franchise resets (the entering transition)');
update public.uir_mcdo_sends set state = 'queued', ai_tidy = 'applied' where uir_id = pg_temp.uir(701);
update public.mcdo_detachment_recon set classification = 'franchise', note = 'still franchise' where detachment_id = 'd0000000-0000-4000-8000-000000000003';
select is((select state || '/' || ai_tidy from public.uir_mcdo_sends where uir_id = pg_temp.uir(701)), 'queued/applied', 'franchise -> franchise resets nothing');
delete from public.mcdo_detachment_recon where detachment_id = 'd0000000-0000-4000-8000-000000000003';

-- (e) claim ordering, claimed first: a queued row claimed by mcdo_send_claim (sending, claim C, rev R), then the franchise insert -> received, claim cleared,
-- and begin_attempt for that claim returns null: the franchise report is never POSTed (begin_attempt requires state sending + the same claim_id + the same input_rev)
select pg_temp.mk3(706);
update public.uir_mcdo_sends set state = 'queued', incident_day = '2000-01-01', ready_at = now() - interval '1 minute' where uir_id = pg_temp.uir(706);
select pg_temp.base();
select is((select uir_id from public.mcdo_send_claim('backlog', 'ee000000-0000-4000-8000-000000000001', 'c1a10000-0000-4000-8000-0000000000e1')), pg_temp.uir(706), 'franchise ordering: the queued row is claimed first');
select set_config('pgtap.rev706', (select input_rev::text from public.uir_mcdo_sends where uir_id = pg_temp.uir(706)), true);
update public.uir_mcdo_sends set store_hash = 'sh1', mapping_version = 1 where uir_id = pg_temp.uir(706);
insert into public.mcdo_detachment_recon (detachment_id, classification) values ('d0000000-0000-4000-8000-000000000003', 'franchise');
select is((select state || '/' || (claim_id is null)::text from public.uir_mcdo_sends where uir_id = pg_temp.uir(706)), 'received/true',
  'claimed then franchise: the row is received and its claim is cleared');
select is(pg_temp.b(pg_temp.uir(706), p_claim => 'c1a10000-0000-4000-8000-0000000000e1', p_rev => current_setting('pgtap.rev706')::int), null,
  'claimed then franchise: begin_attempt for the old claim returns null (failure caught: a franchise report dispatched to McDo)');
-- franchise committed first: the post's reports are received, never queued, so a claim has nothing of that post to take
select pg_temp.mk3(707);
select pg_temp.base();
select is((select count(*)::int from public.mcdo_send_claim('backlog', 'ee000000-0000-4000-8000-000000000001', gen_random_uuid()) c where c.uir_id in (pg_temp.uir(706), pg_temp.uir(707))), 0,
  'franchise first: mcdo_send_claim returns none of the post''s reports (they are received, not queued)');

-- (f) mcdo_transition accepts the new state, with its audit event
select is(public.mcdo_transition(pg_temp.uir(707), array['received'], null, 'skipped_franchise', '{}'::jsonb, null, 'classifier', 'franchise'), true, 'transition: skipped_franchise is a valid target');
select is(pg_temp.st(707), 'skipped_franchise', 'transition: the row is skipped_franchise');
-- ... and mcdo_row_locked does not lock it: a later franchise exit can still reset it (checked by (b) above)

-- (g) mcdo_change_classification (compare-and-set under the detachments row lock), as the service_role app calls it
select is(has_function_privilege('anon', 'public.mcdo_change_classification(uuid,uuid,text,text,text,uuid,uuid[])', 'EXECUTE')
       or has_function_privilege('authenticated', 'public.mcdo_change_classification(uuid,uuid,text,text,text,uuid,uuid[])', 'EXECUTE')
       or exists (select 1 from pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
                   where p.oid = 'public.mcdo_change_classification(uuid,uuid,text,text,text,uuid,uuid[])'::regprocedure and a.grantee = 0), false,
  'mcdo_change_classification: not executable by anon, authenticated or PUBLIC');
select is(has_function_privilege('service_role', 'public.mcdo_change_classification(uuid,uuid,text,text,text,uuid,uuid[])', 'EXECUTE'), true, 'mcdo_change_classification: executable by service_role');
select is(has_function_privilege('authenticated', 'public.mcdo_recon_franchise_reset()', 'EXECUTE') or has_function_privilege('anon', 'public.mcdo_recon_franchise_reset()', 'EXECUTE'), false,
  'the reset trigger function is not callable by a session role');
set local role authenticated;
select set_config('request.jwt.claims', '{"role":"authenticated"}', true);
select throws_ok($$ select public.mcdo_change_classification('d0000000-0000-4000-8000-000000000004', 'c0000000-0000-4000-8000-000000000001', null, 'franchise', null, 'a0000000-0000-4000-8000-000000000007') $$,
  '42501', null, 'authenticated cannot call mcdo_change_classification (a session user could otherwise hide a post''s reports)');
reset role;
select is(public.mcdo_change_classification('d0000000-0000-4000-8000-000000000004', 'c0000000-0000-4000-8000-000000000002', null, 'franchise', null, 'a0000000-0000-4000-8000-000000000007'),
  jsonb_build_object('status', 'not_mcdo'), 'change: a client mismatch is not_mcdo and writes nothing');
select is(public.mcdo_change_classification('d0000000-0000-4000-8000-000000000004', 'c0000000-0000-4000-8000-000000000001', 'roving', 'franchise', null, 'a0000000-0000-4000-8000-000000000007'),
  jsonb_build_object('status', 'stale', 'current', null), 'change: the caller expected roving but the post is unclassified: stale (failure caught: two operators silently overwriting each other)');
select is((select count(*)::int from public.mcdo_detachment_recon where detachment_id = 'd0000000-0000-4000-8000-000000000004'), 0, 'change: stale writes nothing');
select is(public.mcdo_change_classification('d0000000-0000-4000-8000-000000000004', 'c0000000-0000-4000-8000-000000000001', null, null, null, 'a0000000-0000-4000-8000-000000000007'),
  jsonb_build_object('status', 'ok', 'changed', false), 'change: unclassified -> unclassified is changed:false (no false audit, F8: the unchanged check runs before the delete branch)');
select is(public.mcdo_change_classification('d0000000-0000-4000-8000-000000000004', 'c0000000-0000-4000-8000-000000000001', null, 'franchise', 'first note', 'a0000000-0000-4000-8000-000000000007'),
  jsonb_build_object('status', 'ok', 'changed', true), 'change: unclassified -> franchise is ok, changed');
select ok((select classification = 'franchise' and note = 'first note' and reviewed_by = 'a0000000-0000-4000-8000-000000000007' from public.mcdo_detachment_recon where detachment_id = 'd0000000-0000-4000-8000-000000000004'),
  'change: the row carries the classification, note and reviewer');
select is(public.mcdo_change_classification('d0000000-0000-4000-8000-000000000004', 'c0000000-0000-4000-8000-000000000001', 'franchise', 'franchise', 'a different note', 'a0000000-0000-4000-8000-000000000004'),
  jsonb_build_object('status', 'ok', 'changed', false), 'change: franchise -> franchise is changed:false');
select ok((select note = 'first note' and reviewed_by = 'a0000000-0000-4000-8000-000000000007' from public.mcdo_detachment_recon where detachment_id = 'd0000000-0000-4000-8000-000000000004'),
  'change: an unchanged value leaves the reviewer and note untouched (failure caught: a resave overwriting who decided)');
select is(public.mcdo_change_classification('d0000000-0000-4000-8000-000000000004', 'c0000000-0000-4000-8000-000000000001', 'franchise', 'roving', 'now roving', 'a0000000-0000-4000-8000-000000000004'),
  jsonb_build_object('status', 'ok', 'changed', true), 'change: franchise -> roving is ok, changed');
select is((select classification || '/' || note from public.mcdo_detachment_recon where detachment_id = 'd0000000-0000-4000-8000-000000000004'), 'roving/now roving', 'change: franchise -> roving updated the row');
select is(public.mcdo_change_classification('d0000000-0000-4000-8000-000000000004', 'c0000000-0000-4000-8000-000000000001', 'roving', 'franchise', null, 'a0000000-0000-4000-8000-000000000004'),
  jsonb_build_object('status', 'ok', 'changed', true), 'change: roving -> franchise with no new note is ok, changed');
select is((select classification || '/' || note from public.mcdo_detachment_recon where detachment_id = 'd0000000-0000-4000-8000-000000000004'), 'franchise/now roving',
  'change: a class change with no new note keeps the stored note (failure caught: changing a classified post''s class wipes its note while the card still shows it)');
select is(public.mcdo_change_classification('d0000000-0000-4000-8000-000000000004', 'c0000000-0000-4000-8000-000000000001', 'franchise', 'roving', null, 'a0000000-0000-4000-8000-000000000004'),
  jsonb_build_object('status', 'ok', 'changed', true), 'change: franchise -> roving with no new note is ok, changed (restores the fixture state for the steps below)');
select is(public.mcdo_change_classification('d0000000-0000-4000-8000-000000000004', 'c0000000-0000-4000-8000-000000000001', 'roving', null, null, 'a0000000-0000-4000-8000-000000000004'),
  jsonb_build_object('status', 'ok', 'changed', true), 'change: p_to null deletes the row (back to the needs-review queue)');
select is((select count(*)::int from public.mcdo_detachment_recon where detachment_id = 'd0000000-0000-4000-8000-000000000004'), 0, 'change: only p_to null deletes');
insert into public.mcdo_stores (id, store_code, store_name, detachment_id, agency) values
  ('52000000-0000-4000-8000-000000000001', 'FR901', 'pgTAP Franchise Linked Store', 'd0000000-0000-4000-8000-000000000004', 'Eaglewatch');
select is(public.mcdo_change_classification('d0000000-0000-4000-8000-000000000004', 'c0000000-0000-4000-8000-000000000001', null, 'franchise', null, 'a0000000-0000-4000-8000-000000000007'),
  jsonb_build_object('status', 'linked'), 'change: a post with a linked store cannot be classified (linked)');
select is((select count(*)::int from public.mcdo_detachment_recon where detachment_id = 'd0000000-0000-4000-8000-000000000004'), 0, 'change: linked writes nothing');

-- (S1) mcdo_franchise_pending_sends: the sweep's bounded read (received / held sends of franchise posts, ascending uir_id, capped in the database)
select is(has_function_privilege('anon', 'public.mcdo_franchise_pending_sends(integer)', 'EXECUTE') or has_function_privilege('authenticated', 'public.mcdo_franchise_pending_sends(integer)', 'EXECUTE')
       or exists (select 1 from pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
                   where p.oid = 'public.mcdo_franchise_pending_sends(integer)'::regprocedure and a.grantee = 0), false,
  'mcdo_franchise_pending_sends: not executable by anon, authenticated or PUBLIC');
select is(has_function_privilege('service_role', 'public.mcdo_franchise_pending_sends(integer)', 'EXECUTE'), true, 'mcdo_franchise_pending_sends: executable by service_role');
set local role authenticated;
select set_config('request.jwt.claims', '{"role":"authenticated"}', true);
select throws_ok($$ select * from public.mcdo_franchise_pending_sends(10) $$, '42501', null, 'authenticated cannot call mcdo_franchise_pending_sends');
reset role;
insert into public.stores (id, name, area, client_id, detachment_id) values
  ('53000000-0000-4000-8000-000000000001', 'pgTAP Franchise Store Row', 'NCR', 'c0000000-0000-4000-8000-000000000001', 'd0000000-0000-4000-8000-000000000004');
select pg_temp.mk3(710, 'd0000000-0000-4000-8000-000000000004');   -- the post's own report: received
select pg_temp.mk3(711, 'd0000000-0000-4000-8000-000000000004');   -- sent: not owed a skip
select pg_temp.mk3(712, 'd0000000-0000-4000-8000-000000000004');   -- held: owed
select pg_temp.mk3(713, 'd0000000-0000-4000-8000-000000000001');   -- another post, not franchise
insert into public.guard_uirs (id, guard_id, submitted_by, store_id, detachment_id, review_status, incident_date, incident_type, risk_category, what_text)
  values (pg_temp.uir(714), 'e0000000-0000-4000-8000-000000000002', 'a0000000-0000-4000-8000-000000000004', '53000000-0000-4000-8000-000000000001', null, 'approved', '2026-11-01 02:00+00', 'Theft', 'blue', 'synthetic 714');   -- reaches the post through its store
update public.uir_mcdo_sends set state = 'sent', response_id = '71100' where uir_id = pg_temp.uir(711);
update public.uir_mcdo_sends set state = 'held', hold_reasons = '{no_store_link}' where uir_id = pg_temp.uir(712);
select is((select count(*)::int from public.mcdo_franchise_pending_sends(1000) where uir_id >= pg_temp.uir(710)), 0, 'franchise pending: nothing for these reports while their post is not classified franchise');   -- (earlier fixtures leave other franchise rows below uir 710)
insert into public.mcdo_detachment_recon (detachment_id, classification) values ('d0000000-0000-4000-8000-000000000004', 'franchise');   -- the trigger resets 710 / 712 / 714 to received
update public.uir_mcdo_sends set state = 'held', hold_reasons = '{no_store_link}' where uir_id = pg_temp.uir(712);
select is((select array_agg(uir_id order by uir_id) from public.mcdo_franchise_pending_sends(1000) where uir_id >= pg_temp.uir(710)), array[pg_temp.uir(710), pg_temp.uir(712), pg_temp.uir(714)],
  'franchise pending: received and held sends of the post, by its own detachment or through its store, ascending; sent and other posts excluded (failure caught: the sweep skips a report it should, or touches a settled or non-franchise one)');
select is((select array_agg(uir_id order by uir_id) from public.mcdo_franchise_pending_sends(2)), (select array_agg(uir_id order by uir_id) from (select uir_id from public.mcdo_franchise_pending_sends(1000) order by uir_id limit 2) x),
  'franchise pending: the limit is applied in the database, lowest uir_id first');
select is((select count(*)::int from public.mcdo_franchise_pending_sends(2)), 2, 'franchise pending: p_limit 2 returns exactly 2 rows');

-- (F6) deleting a post that carries a franchise row, as an admin-tier session: the FK cascade removes the row, the trigger resets nothing and nothing fails
insert into auth.users (id, email, aud, role) values ('a0000000-0000-4000-8000-000000000008', 'pgtap-mcdo-admin-delete@pgtap.invalid', 'authenticated', 'authenticated');
update public.profiles set roles = array['admin'], status = 'active' where id = 'a0000000-0000-4000-8000-000000000008';
insert into public.mcdo_detachment_recon (detachment_id, classification) values ('d0000000-0000-4000-8000-000000000005', 'franchise');
select pg_temp.mk3(708, 'd0000000-0000-4000-8000-000000000005');
update public.uir_mcdo_sends set state = 'skipped_franchise' where uir_id = pg_temp.uir(708);
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"a0000000-0000-4000-8000-000000000008","role":"authenticated"}', true);
select lives_ok($$ delete from public.detachments where id = 'd0000000-0000-4000-8000-000000000005' $$, 'deleting a post with a franchise row as an admin-tier session succeeds (the trigger must not fail the cascade)');
reset role;
select is((select count(*)::int from public.detachments where id = 'd0000000-0000-4000-8000-000000000005') + (select count(*)::int from public.mcdo_detachment_recon where detachment_id = 'd0000000-0000-4000-8000-000000000005'), 0,
  'the post and its recon row are gone');
-- (the report itself ends not_eligible: the existing client resync on the FK's SET NULL; the point here is that the franchise trigger did not reset it first)
select is((select count(*)::int from public.uir_mcdo_send_events where uir_id = pg_temp.uir(708) and from_state = 'skipped_franchise' and to_state = 'received'), 0,
  'deleting the post did not run the franchise reset on its report (failure caught: the cascade delete of a franchise post resets or fails on rows of a post that no longer exists)');

-- ===== roving stores (20261228100200): the recon trigger widened to roving, and the list edit ======================================================
-- D6 / D7 are roving posts with a list; the reports use mk3 (approved, `received`). pick rows go in through the insert guard (the pair must be listed).
insert into public.detachments (id, name, area, city, client_id, start_date) values
  ('d0000000-0000-4000-8000-000000000006', 'pgTAP McDo D6 (roving)', 'NCR', 'Pgtap City', 'c0000000-0000-4000-8000-000000000001', '2025-01-01'),
  ('d0000000-0000-4000-8000-000000000007', 'pgTAP McDo D7 (roving)', 'NCR', 'Pgtap City', 'c0000000-0000-4000-8000-000000000001', '2025-01-01');
insert into public.mcdo_stores (id, store_code, store_name) values
  ('59000000-0000-4000-8000-0000000000a1', 'RR001', 'pgTAP Roving RPC 1'),
  ('59000000-0000-4000-8000-0000000000a2', 'RR002', 'pgTAP Roving RPC 2');
insert into public.mcdo_detachment_recon (detachment_id, classification) values
  ('d0000000-0000-4000-8000-000000000006', 'roving'), ('d0000000-0000-4000-8000-000000000007', 'roving');
insert into public.mcdo_roving_stores (detachment_id, mcdo_store_id) values
  ('d0000000-0000-4000-8000-000000000006', '59000000-0000-4000-8000-0000000000a1'),
  ('d0000000-0000-4000-8000-000000000006', '59000000-0000-4000-8000-0000000000a2'),
  ('d0000000-0000-4000-8000-000000000007', '59000000-0000-4000-8000-0000000000a1');
select pg_temp.base();
select pg_temp.mk3(801, 'd0000000-0000-4000-8000-000000000006'); select pg_temp.mk3(802, 'd0000000-0000-4000-8000-000000000006');
select pg_temp.mk3(803, 'd0000000-0000-4000-8000-000000000006'); select pg_temp.mk3(804, 'd0000000-0000-4000-8000-000000000006');
select pg_temp.mk3(805, 'd0000000-0000-4000-8000-000000000006');
update public.uir_mcdo_sends set state = 'queued', ai_tidy = 'applied', prepared_input_rev = input_rev where uir_id = pg_temp.uir(801);
update public.uir_mcdo_sends set state = 'held', hold_reasons = '{no_roving_pick}' where uir_id = pg_temp.uir(802);
update public.uir_mcdo_sends set state = 'sent', response_id = '80300' where uir_id = pg_temp.uir(803);
update public.uir_mcdo_sends set state = 'uncertain' where uir_id = pg_temp.uir(804);
select pg_temp.base();
update public.uir_mcdo_sends set state = 'sending', claim_id = 'c1a10000-0000-4000-8000-000000000001', claimed_at = now(), store_hash = 'sh1', mapping_version = 1 where uir_id = pg_temp.uir(805);
select isnt(pg_temp.b(pg_temp.uir(805)), null, 'roving fixture: row 805 has a dispatching attempt');

-- (b) a roving -> roving change (note only) resets nothing and keeps the list
select is(public.mcdo_change_classification('d0000000-0000-4000-8000-000000000006', 'c0000000-0000-4000-8000-000000000001', 'roving', 'roving', 'note only', 'a0000000-0000-4000-8000-000000000007'),
  jsonb_build_object('status', 'ok', 'changed', false), 'roving -> roving through the RPC is changed:false');
update public.mcdo_detachment_recon set note = 'edited note' where detachment_id = 'd0000000-0000-4000-8000-000000000006';
select is((select state || '/' || ai_tidy from public.uir_mcdo_sends where uir_id = pg_temp.uir(801)) || '/' || (select count(*)::text from public.mcdo_roving_stores where detachment_id = 'd0000000-0000-4000-8000-000000000006'),
  'queued/applied/2', 'a note-only roving edit resets no report and keeps the list (failure caught: a note edit wiping AI / retry state and the list)');

-- (a) roving -> non_store removes the list AND re-decides the unlocked reports in the same call; (c) sent, uncertain and a dispatching row are untouched
select is(public.mcdo_change_classification('d0000000-0000-4000-8000-000000000006', 'c0000000-0000-4000-8000-000000000001', 'roving', 'non_store', null, 'a0000000-0000-4000-8000-000000000007'),
  jsonb_build_object('status', 'ok', 'changed', true), 'roving -> non_store is ok, changed');
select is((select count(*)::int from public.mcdo_roving_stores where detachment_id = 'd0000000-0000-4000-8000-000000000006'), 0,
  'leaving roving deleted the post''s list rows (failure caught: a former roving post keeps a list and its reports keep sending to picked stores)');
select is(pg_temp.st(801) || '/' || pg_temp.st(802), 'received/received', 'leaving roving put the post''s queued and held reports back to received in the same call');
select is(pg_temp.st(803) || '/' || pg_temp.st(804) || '/' || pg_temp.st(805), 'sent/uncertain/sending', 'a sent, an uncertain and a dispatching report are untouched by leaving roving');
select is((select count(*)::int from public.uir_mcdo_attempts where uir_id = pg_temp.uir(805) and phase = 'dispatching'), 1, 'the dispatching attempt is intact');
-- a post that enters roving re-decides its reports too (held "store not linked" becomes "store not picked")
update public.uir_mcdo_sends set state = 'held', hold_reasons = '{no_store_link}' where uir_id = pg_temp.uir(802);
update public.mcdo_detachment_recon set classification = 'roving' where detachment_id = 'd0000000-0000-4000-8000-000000000006';
select is(pg_temp.st(802), 'received', 'entering roving re-decides the post''s held reports (failure caught: the old hold reason surviving the reclassification)');

create function pg_temp.rv(n int) returns int language sql as $$ select input_rev from public.uir_mcdo_sends where uir_id = pg_temp.uir(n) $$;
-- (d) removing a store from a list resets the queued report that was picked for it
select pg_temp.mk3(806, 'd0000000-0000-4000-8000-000000000007');
update public.guard_uirs set mcdo_store_id = '59000000-0000-4000-8000-0000000000a1' where id = pg_temp.uir(806);
update public.uir_mcdo_sends set state = 'queued', ai_tidy = 'applied', prepared_input_rev = input_rev where uir_id = pg_temp.uir(806);
select set_config('pgtap.rev806', pg_temp.rv(806)::text, true);
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select is(public.mcdo_edit_roving_store('d0000000-0000-4000-8000-000000000007', 'c0000000-0000-4000-8000-000000000001', '59000000-0000-4000-8000-0000000000a1', false, null),
  jsonb_build_object('status', 'ok', 'changed', true), 'remove: ok, changed (as service_role)');
reset role;
select is(pg_temp.st(806) || '/' || (pg_temp.rv(806) > current_setting('pgtap.rev806')::int)::text, 'received/true',
  'the queued report picked for the removed store is back to received (failure caught: a report queued for a store the admin just removed is still sent there)');
select is((select mcdo_store_id::text from public.guard_uirs where id = pg_temp.uir(806)), '59000000-0000-4000-8000-0000000000a1', 'the stored pick is kept as history (it is just no longer effective)');

select * from finish();
rollback;
