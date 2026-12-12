-- Proof for uir_mcdo_progress(p jsonb) (plan docs/superpowers/plans/2026-11-12-uir-mcdo-autosend.md, Task 12; spec D14).
-- Runs as the privileged connection (the RPC is service_role only; one assertion switches to `authenticated` to prove it is
-- refused). Synthetic fixtures only; everything rolls back. Run by `supabase test db`.
--
-- Fixture map (D1 = scope under test with stores S1 / S1b; D2 = another detachment with store S2):
--   D1 backlog : 1 sent today (blue, Jan, ai applied) · 2 sent 2 days ago (red, Feb, ai no_fixes) · 3 skipped_duplicate (green, Feb)
--                4 skipped_repeat (blue, Feb) · 5 held [held_type, ai_failed] (blue, 2026-01-01: OLDER than everything) · 6 uncertain
--                (orange, 2026-01-20) · 7 queued (red, Mar, S1b) · 8 sending (blue, Mar, S1b) · 9 awaiting_ai (blue, Mar) · 10 failed
--                (green, Mar) · 11 not_eligible · 12 received (blue, Mar) · 19 skipped_franchise (blue, Mar: counted nowhere)
--   D1 new     : 13 sent today (created 10 min before) · 14 sent 3 days ago (20 min) · 15 sent 10 days ago
--   D2         : 16 backlog sent today · 17 backlog queued 2025-12-01 · 18 new sent today
--   attempts   : mcdo rejected today on 7, mcdo rejected 2 days ago on 2, TEST rejected today on 7 and TEST sent on 1 (never counted),
--                mcdo rejected today on D2's 17 (out of D1's scope)
begin;
create extension if not exists pgtap with schema extensions;
select plan(34);

-- ---- fixtures -------------------------------------------------------------------------------------------------------------
insert into auth.users (id, email, aud, role) values
  ('a0000000-0000-4000-8000-000000000004', 'pgtap-mcdo-prog-guard@pgtap.invalid', 'authenticated', 'authenticated');
insert into public.clients (id, name) values ('c0000000-0000-4000-8000-000000000001', 'McDonalds');
insert into public.detachments (id, name, area, city, client_id, start_date) values
  ('d0000000-0000-4000-8000-000000000001', 'pgTAP McDo D1', 'NCR', 'Pgtap City', 'c0000000-0000-4000-8000-000000000001', '2025-01-01'),
  ('d0000000-0000-4000-8000-000000000002', 'pgTAP McDo D2', 'NCR', 'Pgtap City', 'c0000000-0000-4000-8000-000000000001', '2025-01-01');
insert into public.stores (id, name, area, client_id, detachment_id) values
  ('50000000-0000-4000-8000-000000000001', 'pgTAP S1',  'NCR', 'c0000000-0000-4000-8000-000000000001', 'd0000000-0000-4000-8000-000000000001'),
  ('50000000-0000-4000-8000-000000000002', 'pgTAP S1b', 'NCR', 'c0000000-0000-4000-8000-000000000001', 'd0000000-0000-4000-8000-000000000001'),
  ('50000000-0000-4000-8000-000000000003', 'pgTAP S2',  'NCR', 'c0000000-0000-4000-8000-000000000001', 'd0000000-0000-4000-8000-000000000002');
insert into public.employees (id, employee_type, user_id) values ('e0000000-0000-4000-8000-000000000002', 'guard', 'a0000000-0000-4000-8000-000000000004');
update public.mcdo_form_settings set mcdo_client_id = 'c0000000-0000-4000-8000-000000000001', new_enabled_at = null;
-- other tests / seeds must not leak into the unscoped (global) counts
delete from public.uir_mcdo_sends;

-- an approved McDo UIR (the trigger creates its backlog row), then forced to the state / lane / sent time under test
create function pg_temp.mk(n int, p_det int, p_store int, p_colour text, p_day text, p_state text, p_lane text default 'backlog',
                           p_sent timestamptz default null, p_created timestamptz default null) returns uuid language plpgsql as $$
declare v uuid := ('b2000000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid;
begin
  insert into public.guard_uirs (id, guard_id, submitted_by, store_id, detachment_id, review_status, incident_date, incident_type, risk_category, what_text)
  values (v, 'e0000000-0000-4000-8000-000000000002', 'a0000000-0000-4000-8000-000000000004',
          ('50000000-0000-4000-8000-00000000000' || p_store)::uuid, ('d0000000-0000-4000-8000-00000000000' || p_det)::uuid,
          'approved', (p_day || ' 12:00+08')::timestamptz, 'Theft', p_colour, 'synthetic ' || n);
  update public.uir_mcdo_sends set state = p_state, lane = p_lane, sent_at = p_sent,
         created_at = coalesce(p_created, created_at),
         hold_reasons = case when p_state = 'held' then array['held_type', 'ai_failed'] else '{}' end
   where uir_id = v;
  return v;
end $$;
create function pg_temp.u(n int) returns uuid language sql as $$ select ('b2000000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid $$;
create function pg_temp.pht_today() returns date language sql as $$ select (now() at time zone 'Asia/Manila')::date $$;
create function pg_temp.prog(p jsonb) returns jsonb language sql as $$ select public.uir_mcdo_progress(p) $$;
create function pg_temp.d1() returns jsonb language sql as
  $$ select public.uir_mcdo_progress('{"detachment_ids":["d0000000-0000-4000-8000-000000000001"]}'::jsonb) $$;

select pg_temp.mk(1, 1, 1, 'blue',   '2026-01-10', 'sent', 'backlog', now());
select pg_temp.mk(2, 1, 1, 'red',    '2026-02-05', 'sent', 'backlog', now() - interval '2 days');
select pg_temp.mk(3, 1, 1, 'green',  '2026-02-06', 'skipped_duplicate');
select pg_temp.mk(4, 1, 1, 'blue',   '2026-02-07', 'skipped_repeat');
select pg_temp.mk(5, 1, 1, 'blue',   '2026-01-01', 'held');
select pg_temp.mk(6, 1, 1, 'orange', '2026-01-20', 'uncertain');
select pg_temp.mk(7, 1, 2, 'red',    '2026-03-01', 'queued');
select pg_temp.mk(8, 1, 2, 'blue',   '2026-03-02', 'sending');
select pg_temp.mk(9, 1, 1, 'blue',   '2026-03-03', 'awaiting_ai');
select pg_temp.mk(10, 1, 1, 'green', '2026-03-04', 'failed');
select pg_temp.mk(11, 1, 1, 'blue',  '2026-03-05', 'not_eligible');
select pg_temp.mk(12, 1, 1, 'blue',  '2026-03-06', 'received');
update public.uir_mcdo_sends set ai_tidy = 'applied'  where uir_id = pg_temp.u(1);
update public.uir_mcdo_sends set ai_tidy = 'no_fixes' where uir_id = pg_temp.u(2);
update public.uir_mcdo_sends set ai_tidy = 'pending'  where uir_id = pg_temp.u(9);
select pg_temp.mk(13, 1, 1, 'blue', '2026-11-10', 'sent', 'new', now(), now() - interval '10 minutes');
select pg_temp.mk(14, 1, 1, 'blue', '2026-11-09', 'sent', 'new', now() - interval '3 days', now() - interval '3 days' - interval '20 minutes');
select pg_temp.mk(15, 1, 1, 'blue', '2026-11-01', 'sent', 'new', now() - interval '10 days', now() - interval '10 days' - interval '5 minutes');
select pg_temp.mk(16, 2, 3, 'blue', '2026-01-11', 'sent', 'backlog', now());
select pg_temp.mk(17, 2, 3, 'red',  '2025-12-01', 'queued');
select pg_temp.mk(18, 2, 3, 'blue', '2026-11-10', 'sent', 'new', now(), now() - interval '5 minutes');
-- 19: a franchise report on D1 (backlog, Mar). It must change NO number below: it is not eligible work (bl / nq leave it out, is_remaining ignores it).
select pg_temp.mk(19, 1, 1, 'blue', '2026-03-07', 'skipped_franchise');

insert into public.uir_mcdo_attempts (uir_id, target, payload, payload_hash, definition_hash, phase, outcome, http_status, finished_at) values
  (pg_temp.u(7),  'mcdo', '{}', 'h', 'd', 'replied', 'rejected', 400, now()),
  (pg_temp.u(2),  'mcdo', '{}', 'h', 'd', 'replied', 'rejected', 400, now() - interval '2 days'),
  (pg_temp.u(7),  'test', '{}', 'h', 'd', 'replied', 'rejected', 400, now()),
  (pg_temp.u(1),  'test', '{}', 'h', 'd', 'replied', 'sent', 200, now()),
  (pg_temp.u(17), 'mcdo', '{}', 'h', 'd', 'replied', 'throttled', 429, now());

-- ===== closure =============================================================================================================
select is(has_function_privilege('authenticated', 'public.uir_mcdo_progress(jsonb)', 'execute'), false, 'authenticated cannot EXECUTE');
select is(has_function_privilege('anon', 'public.uir_mcdo_progress(jsonb)', 'execute'), false, 'anon cannot EXECUTE');
select is(has_function_privilege('service_role', 'public.uir_mcdo_progress(jsonb)', 'execute'), true, 'service_role can EXECUTE');
select is((select count(*)::int from pg_proc p, lateral aclexplode(p.proacl) a
            where p.oid = 'public.uir_mcdo_progress(jsonb)'::regprocedure and a.grantee = 0 and a.privilege_type = 'EXECUTE'),
          0, 'PUBLIC has no EXECUTE');
select is((select p.prosecdef and exists (select 1 from unnest(coalesce(p.proconfig, '{}')) c where c like 'search_path=%')
             from pg_proc p where p.oid = 'public.uir_mcdo_progress(jsonb)'::regprocedure),
          true, 'SECURITY DEFINER with a pinned search_path');
set local role authenticated;
select throws_ok($$select public.uir_mcdo_progress('{}'::jsonb)$$, '42501', null, 'calling it as authenticated is refused');
reset role;

-- ===== D1 scope: counts match the fixtures ===================================================================================
select is((pg_temp.d1() -> 'scoped' -> 'backlog'),
  '{"total":11,"sent":2,"duplicate":1,"repeat":1,"held":1,"queued":2,"awaitingAi":1,"uncertain":1,"failed":1,"notEligibleAfterApproval":1}'::jsonb,
  'backlog block matches the fixtures (not_eligible is outside total)');
select is((pg_temp.d1() -> 'scoped' -> 'newQueue'),
  '{"total":3,"sent":3,"duplicate":0,"repeat":0,"held":0,"queued":0,"awaitingAi":0,"uncertain":0,"failed":0,"notEligibleAfterApproval":0}'::jsonb,
  'newQueue block counts the new-lane rows in scope (the card adds them to the backlog)');
select is((pg_temp.prog('{"detachment_ids":["d0000000-0000-4000-8000-000000000002"]}') -> 'scoped' -> 'newQueue' ->> 'total')::int, 1,
  'newQueue is scoped like the backlog: another detachment sees only its own new-lane rows');
select is((pg_temp.d1() -> 'scoped' -> 'ai'),
  '{"tidied":1,"noFixes":1,"awaitingAi":1,"aiFailed":1}'::jsonb, 'ai block matches the fixtures');
select is((pg_temp.d1() -> 'scoped' -> 'newLane'),
  '{"sentToday":1,"sent7d":2,"avgMinutesApproveToSent":15.0}'::jsonb, 'new-lane block: today, 7 days (10-day-old row excluded), mean minutes');
select is((pg_temp.d1() -> 'scoped' -> 'heldByReason'),
  '[{"reason":"ai_failed","count":1},{"reason":"held_type","count":1}]'::jsonb, 'heldByReason lists each reason');
select is((pg_temp.d1() -> 'scoped' -> 'byMonth'),
  '[{"month":"2026-01","sent":1,"remaining":2},{"month":"2026-02","sent":1,"remaining":0},{"month":"2026-03","sent":0,"remaining":5}]'::jsonb,
  'byMonth: sent vs remaining by incident month (held counts as remaining, repeat / duplicate do not)');
select is((pg_temp.d1() -> 'scoped' -> 'byColour'),
  '[{"colour":"blue","total":6,"sent":1,"remaining":4},{"colour":"green","total":2,"sent":0,"remaining":1},{"colour":"orange","total":1,"sent":0,"remaining":1},{"colour":"red","total":2,"sent":1,"remaining":1}]'::jsonb,
  'byColour matches the fixtures');
select is((pg_temp.d1() -> 'scoped' -> 'topStoresRemaining'),
  '[{"storeId":"50000000-0000-4000-8000-000000000001","name":"pgTAP S1","remaining":5},{"storeId":"50000000-0000-4000-8000-000000000002","name":"pgTAP S1b","remaining":2}]'::jsonb,
  'topStoresRemaining ranks stores by rows still to do');

-- daily: 30 PHT days, newest last
select is((select jsonb_array_length(pg_temp.d1() -> 'scoped' -> 'daily')), 30, 'daily has 30 days');
select is((pg_temp.d1() -> 'scoped' -> 'daily' -> 29 ->> 'day')::date, pg_temp.pht_today(), 'daily ends today (PHT)');
select is((pg_temp.d1() -> 'scoped' -> 'daily' -> 29) - 'day', '{"backlog":1,"new":1,"failed":1}'::jsonb,
  'daily today: one backlog + one new send, one failed mcdo attempt (the test attempts on rows 1 and 7 are not counted)');
select is((pg_temp.d1() -> 'scoped' -> 'daily' -> 27) - 'day', '{"backlog":1,"new":0,"failed":1}'::jsonb, 'daily two days ago');
select is((select sum((e ->> 'failed')::int)::int from jsonb_array_elements(pg_temp.d1() -> 'scoped' -> 'daily') e), 2,
  'failures over 30 days = the two mcdo attempts (test attempts and the other detachment excluded)');

-- ===== doneUpTo ==============================================================================================================
select is(pg_temp.d1() -> 'scoped' -> 'doneUpTo', to_jsonb('2026-01-19'::text),
  'an older uncertain row (2026-01-20) holds doneUpTo back; the older HELD row (2026-01-01) does not');
update public.uir_mcdo_sends set state = 'sent', sent_at = now() where uir_id = pg_temp.u(6);
select is(pg_temp.d1() -> 'scoped' -> 'doneUpTo', to_jsonb('2026-02-28'::text),
  'once the uncertain row is sent, the next unfinished day (2026-03-01) sets doneUpTo; the held row still does not count');

-- ===== scoping ===============================================================================================================
select is((pg_temp.prog('{"detachment_ids":["d0000000-0000-4000-8000-000000000002"]}') -> 'scoped' -> 'backlog' ->> 'total')::int, 2,
  'scoping by detachment_ids changes the scoped counts (D2 has two backlog rows)');
select is(pg_temp.prog('{"detachment_ids":["d0000000-0000-4000-8000-000000000002"]}') -> 'scoped' -> 'doneUpTo', to_jsonb('2025-11-30'::text),
  'doneUpTo is computed inside the scope');
select is((pg_temp.prog('{"store_ids":["50000000-0000-4000-8000-000000000002"]}') -> 'scoped' -> 'backlog' ->> 'total')::int, 2,
  'scoping by store_ids narrows to that store');
select is((pg_temp.prog('{"detachment_ids":["d0000000-0000-4000-8000-000000000002"],"store_ids":["50000000-0000-4000-8000-000000000002"]}')
            -> 'scoped' -> 'backlog' ->> 'total')::int, 4, 'detachment_ids and store_ids are OR arms');
select is((pg_temp.prog('{"detachment_ids":null,"store_ids":null}') -> 'scoped' -> 'backlog' ->> 'total')::int, 13, 'null scope = every UIR');
select is(pg_temp.prog('{"detachment_ids":[]}') -> 'scoped' -> 'backlog' ->> 'total', '0', 'an empty scope sees nothing');
select throws_ok($$select public.uir_mcdo_progress('{"detachment_ids":"x"}'::jsonb)$$, 'P0001', 'detachment_ids must be an array or null',
  'a malformed scope raises instead of widening');

-- ===== the GLOBAL block ======================================================================================================
update public.mcdo_form_settings set backlog_enabled = true, ai_paused_at = now(), ai_paused_reason = 'cap';
update public.mcdo_form_targets set approved_hash = 'a', definition_hash = 'b' where target = 'mcdo';
select is(pg_temp.d1() -> 'global', pg_temp.prog('{"detachment_ids":["d0000000-0000-4000-8000-000000000002"]}') -> 'global',
  'the global block is identical whatever the scope');
select is(pg_temp.d1() -> 'global', pg_temp.prog(null) -> 'global', 'the global block ignores the scope entirely (null payload too)');
select is((pg_temp.d1() -> 'global') - 'todayPht' - 'lastSentAt' - 'oldestNewReadyAt' - 'oldestBacklogTouchedAt' - 'lastBacklogSentAt' - 'continueAt' - 'backlogStartedOn' - 'sendDaysPht',
  jsonb_build_object('backlogEnabled', true, 'newEnabled', false, 'backlogPaused', false, 'aiPaused', true, 'aiPausedReason', 'cap',
    'sendPaused', false, 'sendPausedReason', null, 'backoffUntil', null, 'importConfirmed', false,
    'ramp', '{"day1":50,"days2to4":200,"after":600}'::jsonb, 'windowStart', '07:00', 'windowEnd', '21:00', 'newCapRun', 20, 'newCapDay', 400,
    'formApproved', true, 'formChanged', true,
    'sentTodayBacklog', 3, 'sentTodayNew', 2, 'backlogRemainingToSend', 6, 'queuedNow', 2),
  'global: settings flags + UNSCOPED counts (sent today backlog 1+1+1, new 1+1, remaining 5 in D1 + 1 in D2, queued 7 + 17)');
select ok((pg_temp.d1() -> 'global') ?& array['oldestNewReadyAt', 'oldestBacklogTouchedAt', 'lastBacklogSentAt'],
  'global carries the three stalled-check inputs (null when nothing is sendable)');
select is(pg_temp.d1() -> 'global' -> 'sendDaysPht',
  jsonb_build_array(pg_temp.pht_today() - 2, pg_temp.pht_today()), 'global sendDaysPht = every PHT day with a backlog send');

select * from finish();
rollback;
