-- Proof for the atomic Ask-SA dedupe (store-shift follow-ups 3, spec section 6), executed as the real session roles
-- (`set local role` + request.jwt.claims). Run by `supabase test db`.
--
-- Under test (supabase/migrations/20261010090100_dq_notify_claims.sql):
--   * public.dq_notify_claims           one claim per (store, shift); closed to every session role
--   * public.send_dq_confirm_post(...)  SECURITY DEFINER, service_role only: claim + deliver in ONE transaction
--   * trg_notifications_guard_dq_confirm_post  refuses the kind unless the RPC set its transaction-local flag
--
-- The backfill ("keeps the latest timestamp, skips malformed rows") and the two-session races are proven in
-- scripts/sql-arms/20261010090100-dq-notify-claims.mjs: they need the PRE-migration state, which a post-migration pgTAP
-- run cannot create.
--
-- Synthetic fixtures only (.invalid addresses, fixed UUIDs); everything rolls back.
begin;
create extension if not exists pgtap with schema extensions;
select plan(43);

-- ---- fixtures, created as the privileged connection ------------------------------------------------------------------
-- handle_new_user() creates each profile; the status is set by hand (the guard-less direct-insert tests need an active user).
insert into auth.users (id, email, aud, role) values
  ('b0b0b0b0-0000-4000-8000-0000000000a1', 'pgtap-dq-admin@pgtap.invalid', 'authenticated', 'authenticated'),
  ('b0b0b0b0-0000-4000-8000-0000000000b1', 'pgtap-dq-r1@pgtap.invalid',    'authenticated', 'authenticated'),
  ('b0b0b0b0-0000-4000-8000-0000000000c1', 'pgtap-dq-r2@pgtap.invalid',    'authenticated', 'authenticated');
update public.profiles set roles = array['admin'], status = 'active' where id = 'b0b0b0b0-0000-4000-8000-0000000000a1';
update public.profiles set roles = array['sa'],    status = 'active' where id in ('b0b0b0b0-0000-4000-8000-0000000000b1',
                                                                                   'b0b0b0b0-0000-4000-8000-0000000000c1');
insert into public.clients (id, name) values ('c2c2c2c2-0000-4000-8000-000000000001', 'pgTAP DQ Client');
insert into public.detachments (id, name, area, city, client_id, start_date)
values ('d2d2d2d2-0000-4000-8000-000000000001', 'pgTAP DQ D1', 'NCR', 'Pgtap City', 'c2c2c2c2-0000-4000-8000-000000000001', '2025-01-01');
insert into public.detachments (id, name, area, city, client_id, start_date)
values ('d2d2d2d2-0000-4000-8000-000000000002', 'pgTAP DQ D2', 'NCR', 'Pgtap City', 'c2c2c2c2-0000-4000-8000-000000000001', '2025-01-01');

-- ===== table shape ========================================================================================================
select has_table('public', 'dq_notify_claims', 'claims table exists');
select is((select relrowsecurity from pg_class where oid = 'public.dq_notify_claims'::regclass), true, 'RLS is on');
select has_trigger('public', 'notifications', 'trg_notifications_guard_dq_confirm_post', 'the guard trigger exists after the migration (created under the cutover lock)');

-- ===== the RPC as service_role ============================================================================================
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);

-- first send: both recipients, in order, with the exact documented shape
select is(
  public.send_dq_confirm_post('d2d2d2d2-0000-4000-8000-000000000001', 'day', now() - interval '7 days', null,
    '[{"recipient_id":"b0b0b0b0-0000-4000-8000-0000000000b1","related_guard_id":null,"payload":{"store":"S","note":"n","title":"t"}},
      {"recipient_id":"b0b0b0b0-0000-4000-8000-0000000000c1","related_guard_id":null,"payload":{"store":"S","note":"n","title":"t"}}]'::jsonb),
  '{"status":"sent","inserted":2,"recipient_ids":["b0b0b0b0-0000-4000-8000-0000000000b1","b0b0b0b0-0000-4000-8000-0000000000c1"]}'::jsonb,
  'first send is sent: 2 inserted, recipients returned in order');
select is((select count(*)::int from public.notifications
            where kind = 'store_shifts.dq_confirm_post' and payload->>'detachment_id' = 'd2d2d2d2-0000-4000-8000-000000000001'),
          2, 'two cards inserted');
select results_eq(
  $$ select payload->>'shift', payload->>'detachment_id', payload->>'title', payload->>'note'
       from public.notifications where kind = 'store_shifts.dq_confirm_post'
        and recipient_id = 'b0b0b0b0-0000-4000-8000-0000000000b1' $$,
  $$ values ('day'::text, 'd2d2d2d2-0000-4000-8000-000000000001'::text, 't'::text, 'n'::text) $$,
  'the RPC stamps detachment_id and shift into the payload and keeps the caller''s own payload keys');
select is((select count(*)::int from public.dq_notify_claims
            where detachment_id = 'd2d2d2d2-0000-4000-8000-000000000001' and shift = 'day'),
          1, 'exactly one claim for the store and shift');

-- second send inside the window: nothing happens
select is(
  public.send_dq_confirm_post('d2d2d2d2-0000-4000-8000-000000000001', 'day', now() - interval '7 days', null,
    '[{"recipient_id":"b0b0b0b0-0000-4000-8000-0000000000b1","related_guard_id":null,"payload":{}}]'::jsonb)
  - 'sent_at',
  '{"status":"already_sent"}'::jsonb, 'a second send in the window is already_sent');
select is((select count(*)::int from public.notifications where kind = 'store_shifts.dq_confirm_post'),
          2, 'nothing was inserted by the second send');
-- already_sent reports WHEN the earlier send happened (the claim's time)
select is(
  (public.send_dq_confirm_post('d2d2d2d2-0000-4000-8000-000000000001', 'day', now() - interval '7 days', null,
    '[{"recipient_id":"b0b0b0b0-0000-4000-8000-0000000000b1","related_guard_id":null,"payload":{}}]'::jsonb)->>'sent_at')::timestamptz,
  (select claimed_at from public.dq_notify_claims
    where detachment_id = 'd2d2d2d2-0000-4000-8000-000000000001' and shift = 'day'),
  'already_sent carries the earlier claim''s timestamp');

-- after the window (claim older than p_since): sends again and takes the claim over
update public.dq_notify_claims set claimed_at = now() - interval '8 days'
 where detachment_id = 'd2d2d2d2-0000-4000-8000-000000000001' and shift = 'day';
select is(
  (public.send_dq_confirm_post('d2d2d2d2-0000-4000-8000-000000000001', 'day', now() - interval '7 days',
    'b0b0b0b0-0000-4000-8000-0000000000a1',
    '[{"recipient_id":"b0b0b0b0-0000-4000-8000-0000000000b1","related_guard_id":null,"payload":{}}]'::jsonb))->>'status',
  'sent', 'a send after the window succeeds');
select is((select count(*)::int from public.notifications where kind = 'store_shifts.dq_confirm_post'),
          3, 'the later send inserted its card');
select results_eq(
  $$ select claimed_at > now() - interval '1 minute', claimed_by from public.dq_notify_claims
      where detachment_id = 'd2d2d2d2-0000-4000-8000-000000000001' and shift = 'day' $$,
  $$ values (true, 'b0b0b0b0-0000-4000-8000-0000000000a1'::uuid) $$,
  'the claim was taken over: fresh claimed_at, claimed_by = the sender');

-- an insert failure inside the RPC leaves no claim, no card
select throws_ok(
  $$ select public.send_dq_confirm_post('d2d2d2d2-0000-4000-8000-000000000001', 'night', now() - interval '7 days', null,
       '[{"recipient_id":null,"related_guard_id":null,"payload":{}}]'::jsonb) $$,
  '23502', null, 'a NULL recipient raises (NOT NULL) and rolls the claim back');
select throws_ok(
  $$ select public.send_dq_confirm_post('d2d2d2d2-0000-4000-8000-000000000001', 'night', now() - interval '7 days', null,
       '[{"recipient_id":"b0b0b0b0-0000-4000-8000-0000000000b1","related_guard_id":null,"payload":{}},
         {"recipient_id":"b0b0b0b0-0000-4000-8000-00000000ffff","related_guard_id":null,"payload":{}}]'::jsonb) $$,
  '23503', null, 'an unknown recipient raises (FK) on the SECOND row');
select is((select count(*)::int from public.dq_notify_claims
            where detachment_id = 'd2d2d2d2-0000-4000-8000-000000000001' and shift = 'night'),
          0, 'no claim left behind by either failed send');
select is((select count(*)::int from public.notifications where kind = 'store_shifts.dq_confirm_post'),
          3, 'no half-delivered card left behind by the failed two-row send (still 3)');

-- argument validation
select throws_ok(
  $$ select public.send_dq_confirm_post('d2d2d2d2-0000-4000-8000-000000000001', 'evening', now(), null,
       '[{"recipient_id":"b0b0b0b0-0000-4000-8000-0000000000b1","related_guard_id":null,"payload":{}}]'::jsonb) $$,
  '22023', 'shift must be day or night', 'a shift other than day / night is refused');
select throws_ok(
  $$ select public.send_dq_confirm_post('d2d2d2d2-0000-4000-8000-000000000001', 'day', now(), null, '[]'::jsonb) $$,
  '22023', 'no recipients', 'an empty recipient list is refused (no claim for nothing)');
select throws_ok(
  $$ select public.send_dq_confirm_post('d2d2d2d2-0000-4000-8000-000000000001', 'day', now(), null, '{"a":1}'::jsonb) $$,
  '22023', 'no recipients', 'a non-array recipient list is refused');
select throws_ok(
  $$ select public.send_dq_confirm_post('d2d2d2d2-0000-4000-8000-000000000001', 'night', null, null,
       '[{"recipient_id":"b0b0b0b0-0000-4000-8000-0000000000b1","related_guard_id":null,"payload":{}}]'::jsonb) $$,
  '22023', 'since is required', 'a NULL window start is refused (it would make every send already_sent)');
select throws_ok(
  $$ select public.send_dq_confirm_post(null, 'day', now(), null,
       '[{"recipient_id":"b0b0b0b0-0000-4000-8000-0000000000b1","related_guard_id":null,"payload":{}}]'::jsonb) $$,
  '22023', 'detachment is required', 'a NULL detachment is refused');

-- recipient_ids follow the CALLER's order (not the planner's), and a payload that is not a JSON object becomes {}
select is(
  public.send_dq_confirm_post('d2d2d2d2-0000-4000-8000-000000000002', 'day', now() - interval '7 days', null,
    '[{"recipient_id":"b0b0b0b0-0000-4000-8000-0000000000c1","related_guard_id":null,"payload":null},
      {"recipient_id":"b0b0b0b0-0000-4000-8000-0000000000b1","related_guard_id":null,"payload":"text"}]'::jsonb),
  '{"status":"sent","inserted":2,"recipient_ids":["b0b0b0b0-0000-4000-8000-0000000000c1","b0b0b0b0-0000-4000-8000-0000000000b1"]}'::jsonb,
  'recipient_ids come back in the caller''s order (second recipient sorts BEFORE the first by id)');
select results_eq(
  $$ select payload from public.notifications where kind = 'store_shifts.dq_confirm_post'
      and payload->>'detachment_id' = 'd2d2d2d2-0000-4000-8000-000000000002' order by recipient_id $$,
  $$ values ('{"shift":"day","detachment_id":"d2d2d2d2-0000-4000-8000-000000000002"}'::jsonb),
            ('{"shift":"day","detachment_id":"d2d2d2d2-0000-4000-8000-000000000002"}'::jsonb) $$,
  'a JSON-null and a JSON-string payload become just the stamp (detachment_id + shift)');

-- the window boundary: a claim EXACTLY p_since old is still inside the window (strict <), one microsecond older is outside
select is(
  (public.send_dq_confirm_post('d2d2d2d2-0000-4000-8000-000000000002', 'night', now() - interval '7 days', null,
    '[{"recipient_id":"b0b0b0b0-0000-4000-8000-0000000000c1","related_guard_id":null,"payload":{}}]'::jsonb))->>'status',
  'sent', 'boundary setup: first night send is sent');
update public.dq_notify_claims set claimed_at = timestamptz '2026-01-01 00:00:00+00'
 where detachment_id = 'd2d2d2d2-0000-4000-8000-000000000002' and shift = 'night';
select is(
  (public.send_dq_confirm_post('d2d2d2d2-0000-4000-8000-000000000002', 'night', timestamptz '2026-01-01 00:00:00+00', null,
    '[{"recipient_id":"b0b0b0b0-0000-4000-8000-0000000000c1","related_guard_id":null,"payload":{}}]'::jsonb))->>'status',
  'already_sent', 'a claim exactly equal to p_since is already_sent (the comparison is strict <)');
select is(
  (public.send_dq_confirm_post('d2d2d2d2-0000-4000-8000-000000000002', 'night', timestamptz '2026-01-01 00:00:00.000001+00', null,
    '[{"recipient_id":"b0b0b0b0-0000-4000-8000-0000000000c1","related_guard_id":null,"payload":{}}]'::jsonb))->>'status',
  'sent', 'a claim one microsecond older than p_since is sent');

-- safety belt: if a row never lands (a future BEFORE INSERT trigger returning NULL drops it), the RPC raises instead of
-- reporting a recipient who got nothing, and the claim rolls back with it. The helper trigger below is the probe.
reset role;
create function pg_temp.dq_drop_one_row() returns trigger language plpgsql as $f$
begin
  if new.kind = 'store_shifts.dq_confirm_post' and new.recipient_id = 'b0b0b0b0-0000-4000-8000-0000000000c1' then
    return null;
  end if;
  return new;
end $f$;
create trigger trg_zz_probe_drop_row before insert on public.notifications
  for each row execute function pg_temp.dq_drop_one_row();
set local role service_role;
select throws_ok(
  $$ select public.send_dq_confirm_post('d2d2d2d2-0000-4000-8000-000000000001', 'night', now() - interval '7 days', null,
       '[{"recipient_id":"b0b0b0b0-0000-4000-8000-0000000000b1","related_guard_id":null,"payload":{}},
         {"recipient_id":"b0b0b0b0-0000-4000-8000-0000000000c1","related_guard_id":null,"payload":{}}]'::jsonb) $$,
  'P0001', 'send_dq_confirm_post inserted 1 of 2 notifications',
  'a dropped row makes the RPC raise rather than report a recipient who got nothing');
select is((select count(*)::int from public.dq_notify_claims
            where detachment_id = 'd2d2d2d2-0000-4000-8000-000000000001' and shift = 'night'),
          0, 'the failed send left no claim behind');
select is((select count(*)::int from public.notifications where kind = 'store_shifts.dq_confirm_post'
                    and payload->>'detachment_id' = 'd2d2d2d2-0000-4000-8000-000000000001' and payload->>'shift' = 'night'),
          0, 'and no card from the partial send (the surviving row rolled back too)');
reset role;
drop trigger trg_zz_probe_drop_row on public.notifications;
set local role service_role;

-- ===== insertion boundary: the trigger ====================================================================================
-- the legacy sender: a direct service_role insert of the kind
select throws_ok(
  $$ insert into public.notifications (recipient_id, kind, payload)
       values ('b0b0b0b0-0000-4000-8000-0000000000b1', 'store_shifts.dq_confirm_post', '{}') $$,
  '42501', 'store_shifts.dq_confirm_post is sent only through send_dq_confirm_post().',
  'a direct service_role insert of the kind (the legacy sender) is refused');
reset role;
select throws_ok(
  $$ insert into public.notifications (recipient_id, kind, payload)
       values ('b0b0b0b0-0000-4000-8000-0000000000b1', 'store_shifts.dq_confirm_post', '{}') $$,
  '42501', null, 'a direct insert of the kind as the privileged connection is refused too');
select lives_ok(
  $$ insert into public.notifications (recipient_id, kind, payload)
       values ('b0b0b0b0-0000-4000-8000-0000000000b1', 'request_materialized', '{}') $$,
  'other kinds are unaffected');
select throws_ok(
  $$ update public.notifications set kind = 'store_shifts.dq_confirm_post'
      where recipient_id = 'b0b0b0b0-0000-4000-8000-0000000000b1' and kind = 'request_materialized' $$,
  '42501', null, 'relabelling another kind INTO the guarded kind is refused');

-- as a signed-in user: even with the flag set by hand, a session role cannot insert the kind
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"b0b0b0b0-0000-4000-8000-0000000000b1","role":"authenticated"}', true);
select set_config('eaglewatch.dq_notify_send', 'on', true);
-- 20261012100100 revokes INSERT from authenticated, so the table privilege now refuses this insert before the trigger runs.
-- To keep proving the TRIGGER layer (exact message, unchanged), restore a permissive insert path for this one assertion
-- and take it away again straight after: the end state is the migration's.
reset role;
grant insert on public.notifications to authenticated;
create policy "pgtap_dq_probe_insert" on public.notifications for insert to authenticated with check (true);
set local role authenticated;
select throws_ok(
  $$ insert into public.notifications (recipient_id, kind, payload)
       values ('b0b0b0b0-0000-4000-8000-0000000000b1', 'store_shifts.dq_confirm_post', '{}') $$,
  '42501', 'store_shifts.dq_confirm_post is sent only through send_dq_confirm_post().',
  'authenticated cannot insert the kind even after setting the flag itself');
select set_config('eaglewatch.dq_notify_send', 'off', true);
reset role;
drop policy "pgtap_dq_probe_insert" on public.notifications;
revoke insert on public.notifications from authenticated;
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"b0b0b0b0-0000-4000-8000-0000000000b1","role":"authenticated"}', true);
-- the recipient can still mark a delivered card read (UPDATE of another column does not fire the guard)
select results_eq(
  $$ with u as (update public.notifications set read_at = now()
                 where recipient_id = 'b0b0b0b0-0000-4000-8000-0000000000b1' and kind = 'store_shifts.dq_confirm_post'
                   and read_at is null returning 1) select count(*)::int from u $$,
  $$ values (3) $$, 'the recipient marks all three of their delivered cards read');

-- ===== grants =============================================================================================================
select throws_ok(
  $$ select public.send_dq_confirm_post('d2d2d2d2-0000-4000-8000-000000000001', 'day', now(), null,
       '[{"recipient_id":"b0b0b0b0-0000-4000-8000-0000000000b1","related_guard_id":null,"payload":{}}]'::jsonb) $$,
  '42501', null, 'authenticated cannot execute the RPC');
select throws_ok($$ select * from public.dq_notify_claims $$, '42501', null, 'authenticated cannot read claims');
select throws_ok(
  $$ insert into public.dq_notify_claims (detachment_id, shift, claimed_at)
       values ('d2d2d2d2-0000-4000-8000-000000000001', 'night', now()) $$,
  '42501', null, 'authenticated cannot write claims');
reset role;
set local role anon;
select throws_ok(
  $$ select public.send_dq_confirm_post('d2d2d2d2-0000-4000-8000-000000000001', 'day', now(), null,
       '[{"recipient_id":"b0b0b0b0-0000-4000-8000-0000000000b1","related_guard_id":null,"payload":{}}]'::jsonb) $$,
  '42501', null, 'anon cannot execute the RPC');
select throws_ok($$ select * from public.dq_notify_claims $$, '42501', null, 'anon cannot read claims');
reset role;
select is(has_function_privilege('authenticated', 'public.notifications_guard_dq_confirm_post()', 'execute'), false,
          'authenticated cannot execute the trigger function');
select is(has_function_privilege('service_role', 'public.send_dq_confirm_post(uuid, text, timestamptz, uuid, jsonb)', 'execute'), true,
          'service_role can execute the RPC');

select * from finish();
rollback;
