-- Proof for the notifications insert / update hardening (store-shift follow-ups 4, Task 2), executed as the real session
-- roles (`set local role` + request.jwt.claims) on the replayed schema. Run by `supabase test db`.
--
-- Under test (supabase/migrations/20261012100100_notifications_insert_hardening.sql):
--   * policy "authenticated_insert" is gone and INSERT / DELETE are revoked from authenticated: a signed-in user cannot
--     insert ANY kind (not for themselves, not for someone else, not the DAR kind the app used to insert this way)
--   * "own_notifications_update" has an explicit WITH CHECK
--   * trg_notifications_guard_user_columns: a session role may change read_at and nothing else
--   * service_role, SECURITY DEFINER senders (send_dq_confirm_post) and the older dq-kind guard trigger are unaffected
--   * the migration header's ROLLBACK block (narrow, kind-limited) restores the old DAR sender and nothing wider, and
--     re-running the forward block re-hardens. The statements are copied verbatim from the migration header: keep in step.
--
-- Synthetic fixtures only (.invalid addresses, fixed UUIDs); everything, including the rollback / re-harden round trip,
-- happens inside this transaction and rolls back.
begin;
create extension if not exists pgtap with schema extensions;
select plan(50);

-- ---- fixtures, created as the privileged connection ------------------------------------------------------------------
insert into auth.users (id, email, aud, role) values
  ('c0c0c0c0-0000-4000-8000-0000000000a1', 'pgtap-notif-a@pgtap.invalid',        'authenticated', 'authenticated'),
  ('c0c0c0c0-0000-4000-8000-0000000000b1', 'pgtap-notif-b@pgtap.invalid',        'authenticated', 'authenticated'),
  ('c0c0c0c0-0000-4000-8000-0000000000c1', 'pgtap-notif-inactive@pgtap.invalid', 'authenticated', 'authenticated');
update public.profiles set roles = array['sa'], status = 'active'   where id in ('c0c0c0c0-0000-4000-8000-0000000000a1',
                                                                                  'c0c0c0c0-0000-4000-8000-0000000000b1');
update public.profiles set roles = array['sa'], status = 'inactive' where id = 'c0c0c0c0-0000-4000-8000-0000000000c1';

insert into public.notifications (id, recipient_id, kind, payload) values
  ('f0f0f0f0-0000-4000-8000-000000000001', 'c0c0c0c0-0000-4000-8000-0000000000a1', 'pgtap.kind', '{"k":"a"}'),
  ('f0f0f0f0-0000-4000-8000-000000000002', 'c0c0c0c0-0000-4000-8000-0000000000b1', 'pgtap.kind', '{"k":"b"}'),
  ('f0f0f0f0-0000-4000-8000-000000000003', 'c0c0c0c0-0000-4000-8000-0000000000c1', 'pgtap.kind', '{"k":"c"}');

-- a SECURITY DEFINER sender and updater, owned by the privileged connection like every real definer RPC
create function public.pgtap_definer_notif(p_to uuid, p_kind text) returns void
  language plpgsql security definer set search_path = public, pg_temp as $f$
begin
  insert into public.notifications (recipient_id, kind, payload) values (p_to, p_kind, '{"via":"definer"}');
  update public.notifications set kind = p_kind || '.edited', payload = '{"via":"definer-edit"}'
   where id = 'f0f0f0f0-0000-4000-8000-000000000003';
end $f$;
grant execute on function public.pgtap_definer_notif(uuid, text) to authenticated;

-- runs an UPDATE as the CALLER (SECURITY INVOKER) and returns how many rows it touched
create function public.pgtap_try_update(p_id uuid, p_set text) returns integer
  language plpgsql security invoker set search_path = public, pg_temp as $f$
declare n integer;
begin
  execute format('update public.notifications set %s where id = $1', p_set) using p_id;
  get diagnostics n = row_count;
  return n;
end $f$;
grant execute on function public.pgtap_try_update(uuid, text) to authenticated;

-- a client + store for send_dq_confirm_post
insert into public.clients (id, name) values ('c3c3c3c3-0000-4000-8000-000000000001', 'pgTAP Notif Client');
insert into public.detachments (id, name, area, city, client_id, start_date)
values ('d3d3d3d3-0000-4000-8000-000000000001', 'pgTAP Notif D1', 'NCR', 'Pgtap City', 'c3c3c3c3-0000-4000-8000-000000000001', '2025-01-01');

-- ===== catalog shape ======================================================================================================
select has_trigger('public', 'notifications', 'trg_notifications_guard_user_columns', 'the update guard trigger exists');
select is((select count(*)::int from pg_policies where schemaname = 'public' and tablename = 'notifications' and cmd = 'INSERT'),
          0, 'no INSERT policy remains on notifications');
select is(has_table_privilege('authenticated', 'public.notifications', 'INSERT'), false, 'authenticated has no INSERT grant');
select is(has_table_privilege('authenticated', 'public.notifications', 'DELETE'), false, 'authenticated has no DELETE grant');
select is(has_table_privilege('authenticated', 'public.notifications', 'SELECT'), true,  'authenticated keeps SELECT');
select is((select email_attempts::text || '/' || coalesce(email_retry_at::text, 'null') from public.notifications where id = 'f0f0f0f0-0000-4000-8000-000000000001'), '0/null',
          'a new notification has email_attempts 0 and no retry time (due now)');
select is(has_table_privilege('authenticated', 'public.notifications', 'UPDATE'), true,  'authenticated keeps UPDATE (read_at)');
select is(has_table_privilege('anon', 'public.notifications', 'INSERT'), false, 'anon has no INSERT grant');
select isnt((select with_check from pg_policies where schemaname = 'public' and tablename = 'notifications'
              and policyname = 'own_notifications_update'), null, 'own_notifications_update now has an explicit WITH CHECK');

-- ===== a signed-in user can insert nothing ================================================================================
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"c0c0c0c0-0000-4000-8000-0000000000a1","role":"authenticated"}', true);

select throws_ok(
  $$ insert into public.notifications (recipient_id, kind, payload)
       values ('c0c0c0c0-0000-4000-8000-0000000000a1', 'pgtap.kind', '{}') $$,
  '42501', null, 'insert of an arbitrary kind for yourself is refused');
select throws_ok(
  $$ insert into public.notifications (recipient_id, kind, payload)
       values ('c0c0c0c0-0000-4000-8000-0000000000b1', 'request_approved', '{"forged":true}') $$,
  '42501', null, 'insert of a forged guard-request kind for ANOTHER user is refused');
select throws_ok(
  $$ insert into public.notifications (recipient_id, kind, payload)
       values ('c0c0c0c0-0000-4000-8000-0000000000b1', 'dar.idof_shortfall', '{}') $$,
  '42501', null, 'insert of dar.idof_shortfall (the kind the app used to insert this way) is refused');
select throws_ok(
  $$ delete from public.notifications where id = 'f0f0f0f0-0000-4000-8000-000000000001' $$,
  '42501', null, 'a recipient cannot delete their own notification');

-- ===== the recipient can change read state only ===========================================================================
select lives_ok(
  $$ update public.notifications set read_at = now() where id = 'f0f0f0f0-0000-4000-8000-000000000001' $$,
  'the recipient can mark their own row read');
select isnt((select read_at from public.notifications where id = 'f0f0f0f0-0000-4000-8000-000000000001'), null,
            'and read_at is set');
select lives_ok(
  $$ update public.notifications set read_at = null where id = 'f0f0f0f0-0000-4000-8000-000000000001' $$,
  'the recipient can mark it unread again (unified-read-actions)');
select is((select read_at from public.notifications where id = 'f0f0f0f0-0000-4000-8000-000000000001'), null::timestamptz,
          'and read_at is cleared');
select lives_ok(
  $$ update public.notifications set read_at = now() where recipient_id = 'c0c0c0c0-0000-4000-8000-0000000000a1' and read_at is null $$,
  'mark-all-read (a multi-row read_at update) works');

select throws_ok(
  $$ update public.notifications set kind = 'request_approved' where id = 'f0f0f0f0-0000-4000-8000-000000000001' $$,
  '42501', 'A notification''s recipient may only change its read state.', 'the recipient cannot rewrite kind');
select throws_ok(
  $$ update public.notifications set payload = '{"forged":true}' where id = 'f0f0f0f0-0000-4000-8000-000000000001' $$,
  '42501', 'A notification''s recipient may only change its read state.', 'the recipient cannot rewrite payload');
select throws_ok(
  $$ update public.notifications set recipient_id = 'c0c0c0c0-0000-4000-8000-0000000000b1' where id = 'f0f0f0f0-0000-4000-8000-000000000001' $$,
  '42501', null, 'the recipient cannot hand the row to someone else (recipient_id)');
select throws_ok(
  $$ update public.notifications set created_at = now() - interval '1 year' where id = 'f0f0f0f0-0000-4000-8000-000000000001' $$,
  '42501', 'A notification''s recipient may only change its read state.', 'the recipient cannot rewrite created_at');
select throws_ok(
  $$ update public.notifications set email_sent_at = now() where id = 'f0f0f0f0-0000-4000-8000-000000000001' $$,
  '42501', 'A notification''s recipient may only change its read state.', 'the recipient cannot stamp email_sent_at');
select throws_ok(
  $$ update public.notifications set email_attempts = 5 where id = 'f0f0f0f0-0000-4000-8000-000000000001' $$,
  '42501', 'A notification''s recipient may only change its read state.', 'the recipient cannot change email_attempts (#265: it would park or revive their own email)');
select throws_ok(
  $$ update public.notifications set email_retry_at = now() + interval '1 year' where id = 'f0f0f0f0-0000-4000-8000-000000000001' $$,
  '42501', 'A notification''s recipient may only change its read state.', 'the recipient cannot change email_retry_at');
select throws_ok(
  $$ update public.notifications set read_at = now(), kind = 'request_approved' where id = 'f0f0f0f0-0000-4000-8000-000000000001' $$,
  '42501', 'A notification''s recipient may only change its read state.', 'read_at plus a kind change in one statement is refused as a whole');
select results_eq(
  $$ select kind, payload from public.notifications where id = 'f0f0f0f0-0000-4000-8000-000000000001' $$,
  $$ values ('pgtap.kind'::text, '{"k":"a"}'::jsonb) $$, 'none of the refused writes changed the row');

-- someone else's row: RLS hides it, so the update touches nothing and raises nothing
select is(public.pgtap_try_update('f0f0f0f0-0000-4000-8000-000000000002', 'read_at = now()'), 0, 'a recipient cannot mark ANOTHER user''s row read (0 rows)');
select is(public.pgtap_try_update('f0f0f0f0-0000-4000-8000-000000000002', 'kind = ''x'''), 0, 'nor change its kind (0 rows, hidden by RLS before the guard)');

-- ===== an inactive account changes nothing ================================================================================
select set_config('request.jwt.claims', '{"sub":"c0c0c0c0-0000-4000-8000-0000000000c1","role":"authenticated"}', true);
select is(public.pgtap_try_update('f0f0f0f0-0000-4000-8000-000000000003', 'read_at = now()'), 0, 'an inactive user''s mark-read touches nothing (is_active_user in USING)');

-- ===== the SECURITY DEFINER path is unaffected ============================================================================
select set_config('request.jwt.claims', '{"sub":"c0c0c0c0-0000-4000-8000-0000000000a1","role":"authenticated"}', true);
select lives_ok(
  $$ select public.pgtap_definer_notif('c0c0c0c0-0000-4000-8000-0000000000b1', 'pgtap.definer') $$,
  'a signed-in session calling a SECURITY DEFINER function that inserts AND rewrites a notification still works');

-- ===== anon ===============================================================================================================
set local role anon;
select set_config('request.jwt.claims', '{"role":"anon"}', true);
select throws_ok(
  $$ insert into public.notifications (recipient_id, kind, payload) values ('c0c0c0c0-0000-4000-8000-0000000000a1', 'pgtap.kind', '{}') $$,
  '42501', null, 'anon cannot insert');
select throws_ok(
  $$ update public.notifications set read_at = now() $$,
  '42501', null, 'anon cannot update');

-- ===== service_role and the definer senders ===============================================================================
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select lives_ok(
  $$ insert into public.notifications (recipient_id, kind, payload)
       values ('c0c0c0c0-0000-4000-8000-0000000000a1', 'request_approved', '{}'),
              ('c0c0c0c0-0000-4000-8000-0000000000b1', 'dar.idof_shortfall', '{}') $$,
  'service_role still inserts any kind (every admin-client sender)');
select lives_ok(
  $$ update public.notifications set email_sent_at = now(), kind = 'pgtap.kind.renamed' where id = 'f0f0f0f0-0000-4000-8000-000000000002' $$,
  'service_role still rewrites kind / email_sent_at (the email worker, repairs)');
select is((select kind from public.notifications where id = 'f0f0f0f0-0000-4000-8000-000000000002'), 'pgtap.kind.renamed',
          'and the rewrite landed');
select lives_ok(
  $$ update public.notifications set email_attempts = 2, email_retry_at = now() + interval '2 hours' where id = 'f0f0f0f0-0000-4000-8000-000000000002' $$,
  'service_role can record an unsuccessful email send (email_attempts / email_retry_at, the email sweeps)');
select is((select email_attempts::text || '/' || (email_retry_at is not null)::text from public.notifications where id = 'f0f0f0f0-0000-4000-8000-000000000002'), '2/true',
          'and the unsuccessful-send record landed');
select is(
  (public.send_dq_confirm_post('d3d3d3d3-0000-4000-8000-000000000001', 'day', now() - interval '7 days', null,
    '[{"recipient_id":"c0c0c0c0-0000-4000-8000-0000000000a1","related_guard_id":null,"payload":{}}]'::jsonb))->>'status',
  'sent', 'send_dq_confirm_post (SECURITY DEFINER) still inserts');
select is((select count(*)::int from public.notifications where kind = 'store_shifts.dq_confirm_post'), 1,
          'and its card landed');
select throws_ok(
  $$ insert into public.notifications (recipient_id, kind, payload)
       values ('c0c0c0c0-0000-4000-8000-0000000000a1', 'store_shifts.dq_confirm_post', '{}') $$,
  '42501', 'store_shifts.dq_confirm_post is sent only through send_dq_confirm_post().',
  'the existing dq-kind guard trigger still refuses a direct insert of its kind');

-- ===== ROLLBACK block (migration header) then re-harden ===================================================================
reset role;
-- rollback block, verbatim from the migration header
GRANT INSERT ON public.notifications TO authenticated;
DROP POLICY IF EXISTS "authenticated_insert" ON public.notifications;
CREATE POLICY "authenticated_insert" ON public.notifications
  FOR INSERT TO authenticated
  WITH CHECK ((SELECT is_active_user()) AND kind = 'dar.idof_shortfall');

set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"c0c0c0c0-0000-4000-8000-0000000000a1","role":"authenticated"}', true);
select lives_ok(
  $$ insert into public.notifications (recipient_id, kind, payload)
       values ('c0c0c0c0-0000-4000-8000-0000000000b1', 'dar.idof_shortfall', '{"rolled":"back"}') $$,
  'after the rollback block an authenticated insert of dar.idof_shortfall works (the old DAR sender is back)');
select throws_ok(
  $$ insert into public.notifications (recipient_id, kind, payload)
       values ('c0c0c0c0-0000-4000-8000-0000000000b1', 'request_approved', '{"forged":true}') $$,
  '42501', null, 'but any OTHER kind is still refused (the policy is narrow)');
select throws_ok(
  $$ delete from public.notifications where id = 'f0f0f0f0-0000-4000-8000-000000000001' $$,
  '42501', null, 'and DELETE stays revoked');
select throws_ok(
  $$ update public.notifications set kind = 'request_approved' where id = 'f0f0f0f0-0000-4000-8000-000000000001' $$,
  '42501', 'A notification''s recipient may only change its read state.', 'and the update guard still holds during an app rollback');

reset role;
-- forward block (the migration's step 2 DO block), verbatim: idempotent, so it doubles as the re-harden step
DO $forward$
BEGIN
  PERFORM set_config('lock_timeout', '5s', true);

  -- part 1: no session role inserts or deletes.
  DROP POLICY IF EXISTS "authenticated_insert" ON public.notifications;
  REVOKE INSERT, DELETE ON public.notifications FROM authenticated;

  -- part 2: explicit check on the recipient's own-row UPDATE. Same USING as before (it was the implicit check); WITH CHECK
  -- is stated so a future edit of USING cannot silently loosen what a row may become. ALTER (not DROP + CREATE): atomic,
  -- so no instant exists in which the policy is missing and mark-as-read finds 0 rows.
  ALTER POLICY "own_notifications_update" ON public.notifications
    USING ((SELECT is_active_user()) AND (SELECT auth.uid()) = recipient_id)
    WITH CHECK ((SELECT is_active_user()) AND recipient_id = (SELECT auth.uid()));

  -- part 3: bind the update guard (CREATE OR REPLACE keeps the lock at SHARE ROW EXCLUSIVE; DROP + CREATE would take ACCESS
  -- EXCLUSIVE and block every read).
  CREATE OR REPLACE TRIGGER trg_notifications_guard_user_columns
    BEFORE UPDATE ON public.notifications
    FOR EACH ROW EXECUTE FUNCTION public.notifications_guard_user_columns();
END
$forward$;

set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"c0c0c0c0-0000-4000-8000-0000000000a1","role":"authenticated"}', true);
select throws_ok(
  $$ insert into public.notifications (recipient_id, kind, payload)
       values ('c0c0c0c0-0000-4000-8000-0000000000b1', 'dar.idof_shortfall', '{}') $$,
  '42501', null, 're-hardened: the dar.idof_shortfall insert is refused again');
select throws_ok(
  $$ insert into public.notifications (recipient_id, kind, payload)
       values ('c0c0c0c0-0000-4000-8000-0000000000b1', 'request_approved', '{}') $$,
  '42501', null, 're-hardened: any other kind is refused');
reset role;
select is((select count(*)::int from pg_policies where schemaname = 'public' and tablename = 'notifications' and cmd = 'INSERT'),
          0, 're-hardened: no INSERT policy remains');
select is(has_table_privilege('authenticated', 'public.notifications', 'INSERT'), false, 're-hardened: no INSERT grant');
select lives_ok(
  $$ update public.notifications set read_at = now() where id = 'f0f0f0f0-0000-4000-8000-000000000001' $$,
  'privileged connection control: ordinary writes are unaffected by the whole round trip');

select * from finish();
rollback;
