-- Proof for #2915 (migration 20270118140000_ci_email_send_claim), executed as the real session roles
-- (`set local role authenticated` + request.jwt.claims) against the fully replayed schema. Run by `supabase test db`.
--
-- Under test: ci_claim_email_send / ci_release_email_send and the guard on the three new sa_critical_incidents columns.
--   ALLOW  : an admin-tier session wins the claim, a second admin session is told `in_flight`, release is token-fenced, an aged
--            (10 min) claim is taken over AND the takeover starts a fresh lease (a third claim right after is `in_flight`).
--   OUTCOMES: `changed` for a re-reviewed row (new review_id, same reviewed_at) and for a status change; a legacy NULL review_id
--            matches a NULL expectation only; `gone` for a missing / deleted row; `denied` (never `in_flight`) for an admin-tier
--            user whose profiles.roles lacks the literal 'admin' the UPDATE policy checks; a row with NULL status matches a NULL
--            expectation (null-safe); "replay the last recipients" (last_emailed_at expectation) is `changed` once another send moved it.
--   REOPEN : a status change out of email_sent is refused (55006) while a live claim is held and kept; the review-rollback shape (claim
--            cleared in the same write) and a reopen after the lease passes.
--   DENY   : an admin whose classification is read-only on reports-sa is refused (42501) on both RPCs and on a direct claim-column
--            UPDATE (a full admin is allowed above); the SA who filed the incident cannot INSERT with any of the three columns, cannot set, change or clear a claim or the
--            review generation (42501), cannot call either function (42501), anon has no EXECUTE; a normal SA filing and edit
--            (no claim columns) still succeed. The service role passes the guard trigger. The CHECK rejects half a claim.
--
-- Synthetic fixtures only (.invalid addresses, fixed UUIDs); everything rolls back.
begin;
create extension if not exists pgtap with schema extensions;
select plan(56);

-- ---- fixtures, created as the privileged connection ------------------------------------------------------------------
insert into auth.users (id, email, aud, role) values
  ('c1a00000-0000-4000-8000-0000000000a1', 'pgtap-ciclaim-sa@pgtap.invalid',     'authenticated', 'authenticated'),
  ('c1a00000-0000-4000-8000-0000000000b1', 'pgtap-ciclaim-adm-a@pgtap.invalid',  'authenticated', 'authenticated'),
  ('c1a00000-0000-4000-8000-0000000000b2', 'pgtap-ciclaim-adm-b@pgtap.invalid',  'authenticated', 'authenticated'),
  ('c1a00000-0000-4000-8000-0000000000b3', 'pgtap-ciclaim-dm@pgtap.invalid',     'authenticated', 'authenticated'),
  ('c1a00000-0000-4000-8000-0000000000b4', 'pgtap-ciclaim-ro@pgtap.invalid',     'authenticated', 'authenticated');
-- profiles_elevated_implies_admin would refuse the no-literal-admin tier user below; dropped inside this rolled-back transaction only.
alter table public.profiles drop constraint if exists profiles_elevated_implies_admin;
update public.profiles set roles = array['sa'], status = 'active' where id = 'c1a00000-0000-4000-8000-0000000000a1';
-- admins A and B are classified (an unclassified admin cannot edit any section); the classification has no reports-sa restriction
update public.profiles set roles = array['admin'], status = 'active', admin_classifications = array['deployment']
 where id in ('c1a00000-0000-4000-8000-0000000000b1', 'c1a00000-0000-4000-8000-0000000000b2');
-- admin with a READ-ONLY reports-sa classification: the server actions refuse it (requireSectionEdit), so must the database
update public.profiles set roles = array['admin'], status = 'active', admin_classifications = array['materials'] where id = 'c1a00000-0000-4000-8000-0000000000b4';
insert into public.admin_section_restrictions (classification, section_key, restricted_action) values ('materials', 'reports-sa', 'write') on conflict do nothing;
-- admin TIER (department_manager) without the literal 'admin' the legacy UPDATE policy "own or admin update" still checks
update public.profiles set roles = array['department_manager'], status = 'active' where id = 'c1a00000-0000-4000-8000-0000000000b3';

insert into public.employees (id, employee_type, user_id, linked_user_ids) values
  ('c1e00000-0000-4000-8000-0000000000e1', 'sa', 'c1a00000-0000-4000-8000-0000000000a1', '{}');

-- Incidents (all filed by the SA a1, so the SA-side deny tests act on its OWN rows). Seeded with no JWT: a trusted session.
--   01 email_sent, review R1   02 email_sent, review R2   03 email_sent, legacy NULL review_id   04 soft-deleted
--   05 email_sent, review R1 (the no-literal-admin tier user)   06 email_sent, review R1, claim held by a stranger (deny clears)
--   07 email_sent, review R1 (service role)   08 resolved   09 email_sent, review R1, claim 11 minutes old (a crashed send)
--   21 NULL status (the column is nullable), no review generation   22 email_sent, review R1, last_emailed_at = T1 (the snapshot a replay read)
insert into public.sa_critical_incidents (id, submitted_by, assigned_to, sa_id, incident_date, risk_category, status, review_id, deleted_at) values
  ('c1c00000-0000-4000-8000-000000000001', 'c1a00000-0000-4000-8000-0000000000a1', 'c1a00000-0000-4000-8000-0000000000a1', 'c1e00000-0000-4000-8000-0000000000e1', now(), 'blue', 'email_sent', 'c1d00000-0000-4000-8000-000000000001', null),
  ('c1c00000-0000-4000-8000-000000000002', 'c1a00000-0000-4000-8000-0000000000a1', 'c1a00000-0000-4000-8000-0000000000a1', 'c1e00000-0000-4000-8000-0000000000e1', now(), 'blue', 'email_sent', 'c1d00000-0000-4000-8000-000000000002', null),
  ('c1c00000-0000-4000-8000-000000000003', 'c1a00000-0000-4000-8000-0000000000a1', 'c1a00000-0000-4000-8000-0000000000a1', 'c1e00000-0000-4000-8000-0000000000e1', now(), 'blue', 'email_sent', null, null),
  ('c1c00000-0000-4000-8000-000000000004', 'c1a00000-0000-4000-8000-0000000000a1', 'c1a00000-0000-4000-8000-0000000000a1', 'c1e00000-0000-4000-8000-0000000000e1', now(), 'blue', 'email_sent', 'c1d00000-0000-4000-8000-000000000001', now()),
  ('c1c00000-0000-4000-8000-000000000005', 'c1a00000-0000-4000-8000-0000000000a1', 'c1a00000-0000-4000-8000-0000000000a1', 'c1e00000-0000-4000-8000-0000000000e1', now(), 'blue', 'email_sent', 'c1d00000-0000-4000-8000-000000000001', null),
  ('c1c00000-0000-4000-8000-000000000006', 'c1a00000-0000-4000-8000-0000000000a1', 'c1a00000-0000-4000-8000-0000000000a1', 'c1e00000-0000-4000-8000-0000000000e1', now(), 'blue', 'email_sent', 'c1d00000-0000-4000-8000-000000000001', null),
  ('c1c00000-0000-4000-8000-000000000007', 'c1a00000-0000-4000-8000-0000000000a1', 'c1a00000-0000-4000-8000-0000000000a1', 'c1e00000-0000-4000-8000-0000000000e1', now(), 'blue', 'email_sent', 'c1d00000-0000-4000-8000-000000000001', null),
  ('c1c00000-0000-4000-8000-000000000008', 'c1a00000-0000-4000-8000-0000000000a1', 'c1a00000-0000-4000-8000-0000000000a1', 'c1e00000-0000-4000-8000-0000000000e1', now(), 'blue', 'resolved',   'c1d00000-0000-4000-8000-000000000001', null),
  ('c1c00000-0000-4000-8000-000000000009', 'c1a00000-0000-4000-8000-0000000000a1', 'c1a00000-0000-4000-8000-0000000000a1', 'c1e00000-0000-4000-8000-0000000000e1', now(), 'blue', 'email_sent', 'c1d00000-0000-4000-8000-000000000001', null),
  ('c1c00000-0000-4000-8000-000000000021', 'c1a00000-0000-4000-8000-0000000000a1', 'c1a00000-0000-4000-8000-0000000000a1', 'c1e00000-0000-4000-8000-0000000000e1', now(), 'blue', null,         null, null),
  ('c1c00000-0000-4000-8000-000000000022', 'c1a00000-0000-4000-8000-0000000000a1', 'c1a00000-0000-4000-8000-0000000000a1', 'c1e00000-0000-4000-8000-0000000000e1', now(), 'blue', 'email_sent', 'c1d00000-0000-4000-8000-000000000001', null);
update public.sa_critical_incidents
   set email_send_claim = 'c1f00000-0000-4000-8000-0000000000f6', email_send_claimed_at = now()
 where id = 'c1c00000-0000-4000-8000-000000000006';
update public.sa_critical_incidents
   set email_send_claim = 'c1f00000-0000-4000-8000-0000000000f9', email_send_claimed_at = now() - interval '11 minutes'
 where id = 'c1c00000-0000-4000-8000-000000000009';
update public.sa_critical_incidents set last_emailed_at = '2026-12-01T08:00:00.123456+00' where id = 'c1c00000-0000-4000-8000-000000000022';

-- ===== catalog =====================================================================================================
select is((select tgenabled::text from pg_trigger where tgrelid = 'public.sa_critical_incidents'::regclass and tgname = 'trg_ci_guard_email_send_claim'),
          'O', 'the claim guard trigger exists and is enabled');
select is((select count(*)::int from pg_constraint where conrelid = 'public.sa_critical_incidents'::regclass and conname = 'sa_critical_incidents_email_send_claim_pair_chk'),
          1, 'the claim pair CHECK exists');
select ok(has_function_privilege('authenticated', 'public.ci_claim_email_send(uuid, text, uuid, boolean, timestamptz)', 'EXECUTE'), 'authenticated may call ci_claim_email_send');
select ok(has_function_privilege('authenticated', 'public.ci_release_email_send(uuid, uuid)', 'EXECUTE'), 'authenticated may call ci_release_email_send');
select ok(not has_function_privilege('anon', 'public.ci_claim_email_send(uuid, text, uuid, boolean, timestamptz)', 'EXECUTE')
          and not has_function_privilege('anon', 'public.ci_release_email_send(uuid, uuid)', 'EXECUTE'), 'anon may call neither function');

-- ===== CHECK: half a claim is refused (privileged connection, so only the CHECK can say no) ==============================
select throws_ok($$ update public.sa_critical_incidents set email_send_claim = gen_random_uuid() where id = 'c1c00000-0000-4000-8000-000000000008' $$,
                 '23514', null, 'a claim without its timestamp is refused by the CHECK');
select throws_ok($$ update public.sa_critical_incidents set email_send_claimed_at = now() where id = 'c1c00000-0000-4000-8000-000000000008' $$,
                 '23514', null, 'a claim timestamp without its claim is refused by the CHECK');

-- ===== ALLOW: admin A wins, admin B is told in_flight =====================================================================
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"c1a00000-0000-4000-8000-0000000000b1","role":"authenticated"}', true);
select results_eq($$ select outcome, token is not null from public.ci_claim_email_send('c1c00000-0000-4000-8000-000000000001', 'email_sent', 'c1d00000-0000-4000-8000-000000000001') $$,
                  $$ values ('won'::text, true) $$, 'admin A wins the claim on a matching row and gets a token');

reset role;
select set_config('t.tok_a', (select email_send_claim::text from public.sa_critical_incidents where id = 'c1c00000-0000-4000-8000-000000000001'), true);
select ok(current_setting('t.tok_a') <> '' and (select email_send_claimed_at = now() from public.sa_critical_incidents where id = 'c1c00000-0000-4000-8000-000000000001'),
          'the winner''s token is stored and the claim is stamped with the database clock');

set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"c1a00000-0000-4000-8000-0000000000b2","role":"authenticated"}', true);
select results_eq($$ select outcome, token from public.ci_claim_email_send('c1c00000-0000-4000-8000-000000000001', 'email_sent', 'c1d00000-0000-4000-8000-000000000001') $$,
                  $$ values ('in_flight'::text, null::uuid) $$, 'admin B is refused while A''s claim is younger than the lease (in_flight, no token)');
select results_eq($$ select public.ci_release_email_send('c1c00000-0000-4000-8000-000000000001', 'c1f00000-0000-4000-8000-0000000000ff') $$,
                  $$ values (false) $$, 'releasing with a wrong token clears nothing');

reset role;
select is((select email_send_claim::text from public.sa_critical_incidents where id = 'c1c00000-0000-4000-8000-000000000001'), current_setting('t.tok_a'),
          'A''s claim is intact after the wrong-token release');
-- age A's claim past the 10 minute lease (privileged connection: the claim columns are guarded for sessions)
update public.sa_critical_incidents set email_send_claimed_at = now() - interval '11 minutes' where id = 'c1c00000-0000-4000-8000-000000000001';

set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"c1a00000-0000-4000-8000-0000000000b2","role":"authenticated"}', true);
select results_eq($$ select outcome, token is not null from public.ci_claim_email_send('c1c00000-0000-4000-8000-000000000001', 'email_sent', 'c1d00000-0000-4000-8000-000000000001') $$,
                  $$ values ('won'::text, true) $$, 'admin B takes over a claim older than the lease');

reset role;
select set_config('t.tok_b', (select email_send_claim::text from public.sa_critical_incidents where id = 'c1c00000-0000-4000-8000-000000000001'), true);
select isnt(current_setting('t.tok_b'), current_setting('t.tok_a'), 'the takeover issued a new token');
select ok((select email_send_claimed_at = now() from public.sa_critical_incidents where id = 'c1c00000-0000-4000-8000-000000000001'),
          'the takeover re-stamped the claim time (a fresh lease)');

set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"c1a00000-0000-4000-8000-0000000000b1","role":"authenticated"}', true);
select results_eq($$ select outcome from public.ci_claim_email_send('c1c00000-0000-4000-8000-000000000001', 'email_sent', 'c1d00000-0000-4000-8000-000000000001') $$,
                  $$ values ('in_flight'::text) $$, 'a third claim right after the takeover is in_flight (a takeover born expired would let it win)');
select results_eq(format($q$ select public.ci_release_email_send('c1c00000-0000-4000-8000-000000000001', %L) $q$, current_setting('t.tok_a')),
                  $$ values (false) $$, 'the taken-over sender''s stale release clears nothing');

reset role;
select is((select email_send_claim::text from public.sa_critical_incidents where id = 'c1c00000-0000-4000-8000-000000000001'), current_setting('t.tok_b'),
          'B''s claim survived A''s stale release');

set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"c1a00000-0000-4000-8000-0000000000b2","role":"authenticated"}', true);
select results_eq(format($q$ select public.ci_release_email_send('c1c00000-0000-4000-8000-000000000001', %L) $q$, current_setting('t.tok_b')),
                  $$ values (true) $$, 'the current holder releases its own claim');

reset role;
select results_eq($$ select email_send_claim is null, email_send_claimed_at is null from public.sa_critical_incidents where id = 'c1c00000-0000-4000-8000-000000000001' $$,
                  $$ values (true, true) $$, 'release clears both claim columns');

set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"c1a00000-0000-4000-8000-0000000000b1","role":"authenticated"}', true);
select results_eq($$ select outcome from public.ci_claim_email_send('c1c00000-0000-4000-8000-000000000001', 'email_sent', 'c1d00000-0000-4000-8000-000000000001') $$,
                  $$ values ('won'::text) $$, 'a released row can be claimed again');

-- ===== OUTCOMES: changed / legacy NULL / gone / denied =====================================================================
select results_eq($$ select outcome, token from public.ci_claim_email_send('c1c00000-0000-4000-8000-000000000002', 'email_sent', 'c1d00000-0000-4000-8000-000000000001') $$,
                  $$ values ('changed'::text, null::uuid) $$, 'a re-reviewed row (new review_id, same status and reviewed_at) is `changed` for the old generation');
select results_eq($$ select outcome from public.ci_claim_email_send('c1c00000-0000-4000-8000-000000000008', 'email_sent', 'c1d00000-0000-4000-8000-000000000001') $$,
                  $$ values ('changed'::text) $$, 'a row whose status moved on is `changed`');
select results_eq($$ select outcome from public.ci_claim_email_send('c1c00000-0000-4000-8000-000000000003', 'email_sent', 'c1d00000-0000-4000-8000-000000000001') $$,
                  $$ values ('changed'::text) $$, 'a legacy NULL review_id does not match a real generation');
select results_eq($$ select outcome from public.ci_claim_email_send('c1c00000-0000-4000-8000-000000000003', 'email_sent', null) $$,
                  $$ values ('won'::text) $$, 'a legacy NULL review_id matches a NULL expectation (null-safe)');
select results_eq($$ select outcome from public.ci_claim_email_send('c1c00000-0000-4000-8000-000000000002', 'email_sent', null) $$,
                  $$ values ('changed'::text) $$, 'a NULL expectation does not match a row that has a generation');
select results_eq($$ select outcome from public.ci_claim_email_send('c1c00000-0000-4000-8000-000000000004', 'email_sent', 'c1d00000-0000-4000-8000-000000000001') $$,
                  $$ values ('gone'::text) $$, 'a soft-deleted row is `gone`');
select results_eq($$ select outcome from public.ci_claim_email_send('c1c00000-0000-4000-8000-0000000000ff', 'email_sent', null) $$,
                  $$ values ('gone'::text) $$, 'an unknown id is `gone`');
select results_eq($$ select outcome from public.ci_claim_email_send('c1c00000-0000-4000-8000-000000000006', 'email_sent', 'c1d00000-0000-4000-8000-000000000001') $$,
                  $$ values ('in_flight'::text) $$, 'a stranger''s live claim (seeded) is in_flight for any admin');

-- an admin-TIER user without the literal 'admin' passes the function's own gate, sees the row, but the UPDATE policy refuses the write
select set_config('request.jwt.claims', '{"sub":"c1a00000-0000-4000-8000-0000000000b3","role":"authenticated"}', true);
select results_eq($$ select outcome, token from public.ci_claim_email_send('c1c00000-0000-4000-8000-000000000005', 'email_sent', 'c1d00000-0000-4000-8000-000000000001') $$,
                  $$ values ('denied'::text, null::uuid) $$, 'an admin-tier user the UPDATE policy refuses gets `denied`, not `in_flight`');

reset role;
select results_eq($$ select email_send_claim is null from public.sa_critical_incidents where id = 'c1c00000-0000-4000-8000-000000000005' $$,
                  $$ values (true) $$, 'the denied claim wrote nothing');

-- ===== B6: a NULL status is matched null-safe =============================================================================
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"c1a00000-0000-4000-8000-0000000000b1","role":"authenticated"}', true);
select results_eq($$ select outcome from public.ci_claim_email_send('c1c00000-0000-4000-8000-000000000021', null, null) $$,
                  $$ values ('won'::text) $$, 'a row with NULL status is claimed by a caller that read NULL (not reported as denied)');

-- ===== B4: replaying the last recipients claims against the snapshot revision it read =====================================
reset role;
update public.sa_critical_incidents set last_emailed_at = '2026-12-01T09:30:00.654321+00' where id = 'c1c00000-0000-4000-8000-000000000022';
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"c1a00000-0000-4000-8000-0000000000b1","role":"authenticated"}', true);
select results_eq($$ select outcome, token from public.ci_claim_email_send('c1c00000-0000-4000-8000-000000000022', 'email_sent', 'c1d00000-0000-4000-8000-000000000001', true, '2026-12-01T08:00:00.123456+00') $$,
                  $$ values ('changed'::text, null::uuid) $$, 'a replay that read an older recipient snapshot (another send finished since) is `changed`, not won');
select results_eq($$ select outcome from public.ci_claim_email_send('c1c00000-0000-4000-8000-000000000022', 'email_sent', 'c1d00000-0000-4000-8000-000000000001', true, '2026-12-01T09:30:00.654321+00') $$,
                  $$ values ('won'::text) $$, 'a replay that read the current snapshot wins');

-- ===== B1: reopen and a live send claim are mutually exclusive at the database write ======================================
-- row 01 is email_sent and holds admin A's live claim (won above). The bulk reopen patch changes status and leaves the claim alone.
select throws_ok($$ update public.sa_critical_incidents set status = 'resolved' where id = 'c1c00000-0000-4000-8000-000000000001' $$,
                 '55006', null, 'a reopen (status out of email_sent) is refused while a live send claim is held and kept');
select lives_ok($$ update public.sa_critical_incidents set status = 'resolved', email_send_claim = null, email_send_claimed_at = null where id = 'c1c00000-0000-4000-8000-000000000001' $$,
                'the review rollback (status back to resolved AND the claim cleared in the same write) is not blocked');
select lives_ok($$ update public.sa_critical_incidents set status = 'resolved' where id = 'c1c00000-0000-4000-8000-000000000009' $$,
                'a reopen is allowed once the claim is older than the lease (a crashed send does not block it for ever)');

-- ===== B3: an admin with a READ-ONLY reports-sa classification is refused by the functions and the column guard ===========
select set_config('request.jwt.claims', '{"sub":"c1a00000-0000-4000-8000-0000000000b4","role":"authenticated"}', true);
select throws_ok($$ select * from public.ci_claim_email_send('c1c00000-0000-4000-8000-000000000008', 'resolved', 'c1d00000-0000-4000-8000-000000000001') $$,
                 '42501', null, 'a read-only reports-sa admin cannot claim an email send');
select throws_ok($$ select public.ci_release_email_send('c1c00000-0000-4000-8000-000000000006', 'c1f00000-0000-4000-8000-0000000000f6') $$,
                 '42501', null, 'a read-only reports-sa admin cannot release somebody else''s claim');
select throws_ok($$ update public.sa_critical_incidents set email_send_claim = null, email_send_claimed_at = null where id = 'c1c00000-0000-4000-8000-000000000006' $$,
                 '42501', null, 'a read-only reports-sa admin cannot clear a live claim with a direct UPDATE');
reset role;

-- ===== ALLOW: an admin may change the review generation directly; the service role passes the guard ======================
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"c1a00000-0000-4000-8000-0000000000b1","role":"authenticated"}', true);
select lives_ok($$ update public.sa_critical_incidents set review_id = 'c1d00000-0000-4000-8000-000000000009' where id = 'c1c00000-0000-4000-8000-000000000008' $$,
                'an admin-tier session may write review_id');
reset role;
set local role service_role;
select lives_ok($$ update public.sa_critical_incidents set review_id = 'c1d00000-0000-4000-8000-000000000009', email_send_claim = gen_random_uuid(), email_send_claimed_at = now() where id = 'c1c00000-0000-4000-8000-000000000007' $$,
                'the service role passes the guard trigger (and can set a claim)');
reset role;

-- ===== DENY: the SA who filed the incident ===============================================================================
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"c1a00000-0000-4000-8000-0000000000a1","role":"authenticated"}', true);

select lives_ok($$ insert into public.sa_critical_incidents (id, submitted_by, sa_id, incident_date, risk_category)
                   values ('c1c00000-0000-4000-8000-000000000011', 'c1a00000-0000-4000-8000-0000000000a1', 'c1e00000-0000-4000-8000-0000000000e1', now(), 'blue') $$,
                'a normal SA filing (no claim columns) still succeeds');
select throws_ok($$ insert into public.sa_critical_incidents (id, submitted_by, sa_id, incident_date, risk_category, email_send_claim, email_send_claimed_at)
                    values ('c1c00000-0000-4000-8000-000000000012', 'c1a00000-0000-4000-8000-0000000000a1', 'c1e00000-0000-4000-8000-0000000000e1', now(), 'blue', gen_random_uuid(), now()) $$,
                 '42501', null, 'the SA cannot file an incident that already holds a claim');
select throws_ok($$ insert into public.sa_critical_incidents (id, submitted_by, sa_id, incident_date, risk_category, email_send_claim)
                    values ('c1c00000-0000-4000-8000-000000000013', 'c1a00000-0000-4000-8000-0000000000a1', 'c1e00000-0000-4000-8000-0000000000e1', now(), 'blue', gen_random_uuid()) $$,
                 '42501', null, 'the SA cannot file with only email_send_claim set');
select throws_ok($$ insert into public.sa_critical_incidents (id, submitted_by, sa_id, incident_date, risk_category, email_send_claimed_at)
                    values ('c1c00000-0000-4000-8000-000000000014', 'c1a00000-0000-4000-8000-0000000000a1', 'c1e00000-0000-4000-8000-0000000000e1', now(), 'blue', now()) $$,
                 '42501', null, 'the SA cannot file with only email_send_claimed_at set');
select throws_ok($$ insert into public.sa_critical_incidents (id, submitted_by, sa_id, incident_date, risk_category, review_id)
                    values ('c1c00000-0000-4000-8000-000000000015', 'c1a00000-0000-4000-8000-0000000000a1', 'c1e00000-0000-4000-8000-0000000000e1', now(), 'blue', gen_random_uuid()) $$,
                 '42501', null, 'the SA cannot file with a review_id');

select throws_ok($$ update public.sa_critical_incidents set email_send_claim = gen_random_uuid(), email_send_claimed_at = now() where id = 'c1c00000-0000-4000-8000-000000000008' $$,
                 '42501', null, 'the SA cannot set a claim on its own incident');
select throws_ok($$ update public.sa_critical_incidents set review_id = gen_random_uuid() where id = 'c1c00000-0000-4000-8000-000000000008' $$,
                 '42501', null, 'the SA cannot change the review generation of its own incident');
select throws_ok($$ update public.sa_critical_incidents set email_send_claim = null, email_send_claimed_at = null where id = 'c1c00000-0000-4000-8000-000000000006' $$,
                 '42501', null, 'the SA cannot clear somebody else''s live claim on its own incident');
select results_eq($$ with u as (update public.sa_critical_incidents set what_text = 'filer narrative' where id = 'c1c00000-0000-4000-8000-000000000008' returning 1) select count(*)::int from u $$,
                  $$ values (1) $$, 'the SA still edits an ordinary column of its own incident (1 row)');
select results_eq($$ with u as (update public.sa_critical_incidents set review_id = review_id, email_send_claim = email_send_claim where id = 'c1c00000-0000-4000-8000-000000000008' returning 1) select count(*)::int from u $$,
                  $$ values (1) $$, 'writing a guarded column with its unchanged value is not a change (a whole-row client write still works)');

select throws_ok($$ select * from public.ci_claim_email_send('c1c00000-0000-4000-8000-000000000008', 'resolved', 'c1d00000-0000-4000-8000-000000000009') $$,
                 '42501', null, 'the SA cannot call ci_claim_email_send');
select throws_ok($$ select public.ci_release_email_send('c1c00000-0000-4000-8000-000000000006', 'c1f00000-0000-4000-8000-0000000000f6') $$,
                 '42501', null, 'the SA cannot call ci_release_email_send');

reset role;
select results_eq($$ select email_send_claim::text, email_send_claimed_at is not null from public.sa_critical_incidents where id = 'c1c00000-0000-4000-8000-000000000006' $$,
                  $$ values ('c1f00000-0000-4000-8000-0000000000f6'::text, true) $$, 'the stranger''s claim is untouched after every refused SA attempt');

set local role anon;
select throws_ok($$ select * from public.ci_claim_email_send('c1c00000-0000-4000-8000-000000000008', 'resolved', null) $$,
                 '42501', null, 'anon cannot call ci_claim_email_send (no EXECUTE)');
reset role;

select * from finish();
rollback;
