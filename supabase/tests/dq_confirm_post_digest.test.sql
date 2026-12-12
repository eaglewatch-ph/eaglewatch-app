-- Proof for the Ask-SAs digest RPC (store-shift follow-ups 4, Task 3), executed as the real session roles
-- (`set local role` + request.jwt.claims) on the replayed schema. Run by `supabase test db`.
--
-- Under test (supabase/migrations/20261012100200_dq_confirm_post_digest.sql):
--   * public.send_dq_confirm_post_digest(...)  SECURITY DEFINER, service_role only: claim many pairs + deliver ONE card per
--     recipient in one transaction, through the existing guard trigger (trg_notifications_guard_dq_confirm_post).
--
-- The isolated mechanics (claim order, partial already_sent, safety belts, two-session races, digest vs the single RPC)
-- are proven in scripts/sql-arms/20261012100200-dq-confirm-post-digest.mjs: they need synthetic minimal tables and
-- real concurrent sessions, which a single pgTAP transaction cannot make.
--
-- Synthetic fixtures only (.invalid addresses, fixed UUIDs); everything rolls back.
begin;
create extension if not exists pgtap with schema extensions;
select plan(28);

insert into auth.users (id, email, aud, role) values
  ('b1b1b1b1-0000-4000-8000-0000000000a1', 'pgtap-dg-r1@pgtap.invalid', 'authenticated', 'authenticated'),
  ('b1b1b1b1-0000-4000-8000-0000000000b1', 'pgtap-dg-r2@pgtap.invalid', 'authenticated', 'authenticated');
update public.profiles set roles = array['sa'], status = 'active'
 where id in ('b1b1b1b1-0000-4000-8000-0000000000a1', 'b1b1b1b1-0000-4000-8000-0000000000b1');
insert into public.clients (id, name) values ('c3c3c3c3-0000-4000-8000-000000000001', 'pgTAP DG Client');
insert into public.detachments (id, name, area, city, client_id, start_date) values
  ('d3d3d3d3-0000-4000-8000-000000000001', 'pgTAP DG D1', 'NCR', 'Pgtap City', 'c3c3c3c3-0000-4000-8000-000000000001', '2025-01-01'),
  ('d3d3d3d3-0000-4000-8000-000000000002', 'pgTAP DG D2', 'NCR', 'Pgtap City', 'c3c3c3c3-0000-4000-8000-000000000001', '2025-01-01'),
  ('d3d3d3d3-0000-4000-8000-000000000003', 'pgTAP DG D3', 'NCR', 'Pgtap City', 'c3c3c3c3-0000-4000-8000-000000000001', '2025-01-01');

select has_function('public', 'send_dq_confirm_post_digest', array['jsonb', 'timestamptz', 'uuid', 'jsonb'], 'the digest RPC exists');

-- ===== end to end as service_role ===========================================================================================
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);

-- R1 answers for D1 day, D1 night and D2 day; R2 only for D2 day (a shared store: both SAs are asked).
create temp table dg_res as
select public.send_dq_confirm_post_digest(
  '[{"detachment_id":"d3d3d3d3-0000-4000-8000-000000000001","shift":"day","store":"Alpha"},
    {"detachment_id":"d3d3d3d3-0000-4000-8000-000000000001","shift":"night","store":"Alpha"},
    {"detachment_id":"d3d3d3d3-0000-4000-8000-000000000002","shift":"day","store":"Beta"}]'::jsonb,
  now() - interval '7 days', 'b1b1b1b1-0000-4000-8000-0000000000a1',
  '[{"recipient_id":"b1b1b1b1-0000-4000-8000-0000000000a1","related_guard_id":null,"payload":{"source":"admin","sent_by":"x"},"pairs":[0,1,2]},
    {"recipient_id":"b1b1b1b1-0000-4000-8000-0000000000b1","related_guard_id":null,"payload":{"source":"admin","sent_by":"x"},"pairs":[2]}]'::jsonb) as j;

select is((select j->'pairs'->0->>'status' from dg_res) || ',' || (select j->'pairs'->1->>'status' from dg_res)
          || ',' || (select j->'pairs'->2->>'status' from dg_res),
          'sent,sent,sent', 'all three pairs are claimed and sent');
select is((select j->'pairs'->0->>'detachment_id' from dg_res) || ' ' || (select j->'pairs'->1->>'shift' from dg_res),
          'd3d3d3d3-0000-4000-8000-000000000001 night', 'the reply lists the pairs in the caller''s order');
select is((select jsonb_array_length(j->'recipients') from dg_res), 2, 'two cards inserted, reported as recipients');
select is((select j->'recipients'->1 from dg_res),
          '{"recipient_id":"b1b1b1b1-0000-4000-8000-0000000000b1","stores":[{"detachment_id":"d3d3d3d3-0000-4000-8000-000000000002","shift":"day"}]}'::jsonb,
          'a recipient entry names the stores of its card');
reset role;
select is((select count(*)::int from public.notifications where kind = 'store_shifts.dq_confirm_post'), 2,
          'ONE card per recipient (3 pairs for R1 did not make 3 cards)');
select is(
  (select payload from public.notifications
    where kind = 'store_shifts.dq_confirm_post' and recipient_id = 'b1b1b1b1-0000-4000-8000-0000000000a1'),
  '{"source":"admin","sent_by":"x","digest":true,"stores":[
      {"detachment_id":"d3d3d3d3-0000-4000-8000-000000000001","shift":"day","store":"Alpha"},
      {"detachment_id":"d3d3d3d3-0000-4000-8000-000000000001","shift":"night","store":"Alpha"},
      {"detachment_id":"d3d3d3d3-0000-4000-8000-000000000002","shift":"day","store":"Beta"}]}'::jsonb,
  'the card carries the caller payload plus digest:true and the three stores in order');
select is((select count(*)::int from public.dq_notify_claims
            where detachment_id in ('d3d3d3d3-0000-4000-8000-000000000001', 'd3d3d3d3-0000-4000-8000-000000000002')), 3,
          'three claims, one per store and shift');

-- a repeat inside the window is a no-op that reports already_sent
set local role service_role;
create temp table dg_res2 as
select public.send_dq_confirm_post_digest(
  '[{"detachment_id":"d3d3d3d3-0000-4000-8000-000000000001","shift":"day","store":"Alpha"}]'::jsonb,
  now() - interval '7 days', null,
  '[{"recipient_id":"b1b1b1b1-0000-4000-8000-0000000000a1","related_guard_id":null,"payload":{},"pairs":[0]}]'::jsonb) as j;
select is((select j->'pairs'->0->>'status' from dg_res2), 'already_sent', 'a repeat inside the window is already_sent');
select is((select j->'recipients' from dg_res2), '[]'::jsonb, 'and delivers nothing');
select is((select count(*)::int from public.notifications where kind = 'store_shifts.dq_confirm_post'), 2, 'no extra card from the repeat');

-- a store shift already sent plus a fresh one: the card lists only the fresh one
create temp table dg_res3 as
select public.send_dq_confirm_post_digest(
  '[{"detachment_id":"d3d3d3d3-0000-4000-8000-000000000001","shift":"day","store":"Alpha"},
    {"detachment_id":"d3d3d3d3-0000-4000-8000-000000000003","shift":"day","store":"Gamma"}]'::jsonb,
  now() - interval '7 days', null,
  '[{"recipient_id":"b1b1b1b1-0000-4000-8000-0000000000b1","related_guard_id":null,"payload":{},"pairs":[0,1]}]'::jsonb) as j;
select is((select j->'pairs'->0->>'status' from dg_res3) || ',' || (select j->'pairs'->1->>'status' from dg_res3),
          'already_sent,sent', 'partial: the old pair is already_sent, the new one sent');
reset role;
select is(
  (select payload->'stores' from public.notifications
    where kind = 'store_shifts.dq_confirm_post' and recipient_id = 'b1b1b1b1-0000-4000-8000-0000000000b1'
      and payload->'stores' @> '[{"detachment_id":"d3d3d3d3-0000-4000-8000-000000000003"}]'::jsonb),
  '[{"detachment_id":"d3d3d3d3-0000-4000-8000-000000000003","shift":"day","store":"Gamma"}]'::jsonb,
  'and the second card lists only the freshly claimed store');

-- argument validation (22023), nothing claimed
set local role service_role;
select throws_ok(
  $$ select public.send_dq_confirm_post_digest('[]'::jsonb, now(), null,
       '[{"recipient_id":"b1b1b1b1-0000-4000-8000-0000000000a1","payload":{},"pairs":[0]}]'::jsonb) $$,
  '22023', 'no store shifts', 'an empty pair list is refused');
select throws_ok(
  $$ select public.send_dq_confirm_post_digest('[{"detachment_id":"d3d3d3d3-0000-4000-8000-000000000003","shift":"night","store":"G"}]'::jsonb,
       now(), null, '[]'::jsonb) $$,
  '22023', 'no recipients', 'an empty recipient list is refused');
select throws_ok(
  $$ select public.send_dq_confirm_post_digest('[{"detachment_id":"d3d3d3d3-0000-4000-8000-000000000003","shift":"evening","store":"G"}]'::jsonb,
       now(), null, '[{"recipient_id":"b1b1b1b1-0000-4000-8000-0000000000a1","payload":{},"pairs":[0]}]'::jsonb) $$,
  '22023', null, 'a shift other than day / night is refused');
select throws_ok(
  $$ select public.send_dq_confirm_post_digest('[{"detachment_id":"d3d3d3d3-0000-4000-8000-000000000003","shift":"night","store":"G"}]'::jsonb,
       null, null, '[{"recipient_id":"b1b1b1b1-0000-4000-8000-0000000000a1","payload":{},"pairs":[0]}]'::jsonb) $$,
  '22023', 'since is required', 'a NULL window start is refused');
reset role;
select is((select count(*)::int from public.dq_notify_claims where detachment_id = 'd3d3d3d3-0000-4000-8000-000000000003' and shift = 'night'),
          0, 'a refused call claimed nothing');

-- ===== who may call it, and the insert boundary =============================================================================
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"b1b1b1b1-0000-4000-8000-0000000000a1","role":"authenticated"}', true);
select throws_ok(
  $$ select public.send_dq_confirm_post_digest('[{"detachment_id":"d3d3d3d3-0000-4000-8000-000000000003","shift":"night","store":"G"}]'::jsonb,
       now(), null, '[{"recipient_id":"b1b1b1b1-0000-4000-8000-0000000000a1","payload":{},"pairs":[0]}]'::jsonb) $$,
  '42501', null, 'authenticated cannot execute the digest RPC');
select throws_ok(
  $$ insert into public.notifications (recipient_id, kind, payload)
       values ('b1b1b1b1-0000-4000-8000-0000000000a1', 'store_shifts.dq_confirm_post', '{"digest":true,"stores":[]}') $$,
  '42501', null, 'a direct authenticated insert of the kind is still refused');
-- the recipient reads their own digest card and can mark it read
select results_eq(
  $$ select payload->>'digest', jsonb_array_length(payload->'stores') from public.notifications
      where kind = 'store_shifts.dq_confirm_post' $$,
  $$ values ('true'::text, 3) $$, 'the recipient sees their own digest card with all three stores (and nobody else''s)');
select results_eq(
  $$ with u as (update public.notifications set read_at = now()
                 where kind = 'store_shifts.dq_confirm_post' and read_at is null returning 1) select count(*)::int from u $$,
  $$ values (1) $$, 'the recipient marks it read');
reset role;
set local role anon;
select throws_ok(
  $$ select public.send_dq_confirm_post_digest('[{"detachment_id":"d3d3d3d3-0000-4000-8000-000000000003","shift":"night","store":"G"}]'::jsonb,
       now(), null, '[{"recipient_id":"b1b1b1b1-0000-4000-8000-0000000000a1","payload":{},"pairs":[0]}]'::jsonb) $$,
  '42501', null, 'anon cannot execute the digest RPC');
reset role;
select is(has_function_privilege('service_role', 'public.send_dq_confirm_post_digest(jsonb, timestamptz, uuid, jsonb)', 'execute'), true,
          'service_role can execute it');

-- ===== a stale login (recipient not in auth.users) must not sink the batch ===================================================
-- employees.linked_user_ids has no FK, so a deleted account can still be named; notifications.recipient_id references auth.users.
insert into public.detachments (id, name, area, city, client_id, start_date) values
  ('d3d3d3d3-0000-4000-8000-000000000004', 'pgTAP DG D4', 'NCR', 'Pgtap City', 'c3c3c3c3-0000-4000-8000-000000000001', '2025-01-01'),
  ('d3d3d3d3-0000-4000-8000-000000000005', 'pgTAP DG D5', 'NCR', 'Pgtap City', 'c3c3c3c3-0000-4000-8000-000000000001', '2025-01-01');
set local role service_role;
create temp table dg_stale as
select public.send_dq_confirm_post_digest(
  '[{"detachment_id":"d3d3d3d3-0000-4000-8000-000000000004","shift":"day","store":"Delta"},
    {"detachment_id":"d3d3d3d3-0000-4000-8000-000000000005","shift":"day","store":"Epsilon"}]'::jsonb,
  now() - interval '7 days', null,
  '[{"recipient_id":"b1b1b1b1-0000-4000-8000-0000000000a1","related_guard_id":null,"payload":{},"pairs":[0,1]},
    {"recipient_id":"b1b1b1b1-0000-4000-8000-0000000000ee","related_guard_id":null,"payload":{},"pairs":[0,1]}]'::jsonb) as j;
select is((select j->'pairs'->0->>'status' from dg_stale) || ',' || (select j->'pairs'->1->>'status' from dg_stale),
          'sent,sent', 'one stale login among good ones: the pairs are still sent');
select is((select j->'recipients'->0->>'recipient_id' from dg_stale) || '/' || (select jsonb_array_length(j->'recipients') from dg_stale),
          'b1b1b1b1-0000-4000-8000-0000000000a1/1', 'and only the real login gets a card');
create temp table dg_stale_only as
select public.send_dq_confirm_post_digest(
  '[{"detachment_id":"d3d3d3d3-0000-4000-8000-000000000004","shift":"night","store":"Delta"}]'::jsonb,
  now() - interval '7 days', null,
  '[{"recipient_id":"b1b1b1b1-0000-4000-8000-0000000000ee","related_guard_id":null,"payload":{},"pairs":[0]}]'::jsonb) as j;
select is((select j->'pairs'->0->>'status' from dg_stale_only), 'no_recipient', 'a pair whose only login is stale comes back no_recipient');
reset role;
select is((select count(*)::int from public.dq_notify_claims
            where detachment_id = 'd3d3d3d3-0000-4000-8000-000000000004' and shift = 'night'), 0,
          'and is NOT claimed (so it can be asked again once a valid login exists)');

select * from finish();
rollback;
