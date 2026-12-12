-- Proof for the main/sub-detachment integrity trigger and columns (spec docs/superpowers/specs/2026-10-09-sub-detachments-design.md
-- sections 5.1-5.2). Run by `supabase test db`; everything rolls back, synthetic fixtures only (.invalid addresses, fixed UUIDs).
--
-- Under test (supabase/migrations/20261012120000_sub_detachments_schema.sql):
--   trg_detachments_pool_integrity (BEFORE INSERT OR UPDATE, SECURITY INVOKER, fires AFTER detachments_termination_guard),
--   detachments.parent_detachment_id (self-FK, ON DELETE RESTRICT), the unique partial index on is_main_office,
--   detachment_coverage_health.health = 'pooled' + pooled_into_detachment_id CHECKs.
--
-- Rows 1-17 and 22 run as the ADMIN session (`set local role authenticated` + admin JWT claims), except row 17: detachment_dependents
-- is granted to service_role only (the delete preflight runs on the admin client), so it runs as service_role. Rows 18-21 run as the
-- privileged fixture connection, because detachment_coverage_health grants `authenticated` SELECT only (written by the service-role
-- refresh): an admin insert would fail on permissions instead of exercising the CHECK.
--
-- Also proven here: the bulk set_detachment_status order (sub-first when ending, main-first when reactivating), the one-way
-- coverage-health shape CHECK (a stale pooled_into on a non-pooled row is allowed so the previous refresh code's upsert still works),
-- the early return of the trigger for irrelevant updates, and the parent-missing / sub-as-main-office refusals.
--
-- The refusal messages are owner wording, mirrored in lib/detachments/pool-copy.ts (pool-copy-drift.test.ts keeps the two in step).
begin;
create extension if not exists pgtap with schema extensions;
select plan(62);

-- ---- fixtures, created as the privileged connection ------------------------------------------------------------------
insert into auth.users (id, email, aud, role) values
  ('b1b1b1b1-0000-4000-8000-0000000000a1', 'pgtap-pool-admin@pgtap.invalid', 'authenticated', 'authenticated');
update public.profiles set roles = array['admin'], status = 'active' where id = 'b1b1b1b1-0000-4000-8000-0000000000a1';

insert into public.clients (id, name) values
  ('b1b1b1b1-0000-4000-8000-0000000000c1', 'pgTAP Pool Client A'),
  ('b1b1b1b1-0000-4000-8000-0000000000c2', 'pgTAP Pool Client B');

-- M main, S sub-to-be (both client A / NCR / operational).  X: client B.  Y: client A, other area.  T: terminated yesterday.
-- HQ: the Eaglewatch main office.  W, Z: unlinked client-A NCR stores.  M2 / S2: a terminated main and its terminated sub
-- (the reactivation-order regression, rows 13 and 22).
insert into public.detachments (id, name, area, city, client_id, start_date) values
  ('b1b1b1b1-0000-4000-8000-000000000001', 'pgTAP Pool M',  'NCR',   'Pgtap City', 'b1b1b1b1-0000-4000-8000-0000000000c1', '2025-01-01'),
  ('b1b1b1b1-0000-4000-8000-000000000002', 'pgTAP Pool S',  'NCR',   'Pgtap City', 'b1b1b1b1-0000-4000-8000-0000000000c1', '2025-01-01'),
  ('b1b1b1b1-0000-4000-8000-000000000003', 'pgTAP Pool X',  'NCR',   'Pgtap City', 'b1b1b1b1-0000-4000-8000-0000000000c2', '2025-01-01'),
  ('b1b1b1b1-0000-4000-8000-000000000004', 'pgTAP Pool Y',  'Luzon', 'Pgtap City', 'b1b1b1b1-0000-4000-8000-0000000000c1', '2025-01-01'),
  ('b1b1b1b1-0000-4000-8000-000000000007', 'pgTAP Pool W',  'NCR',   'Pgtap City', 'b1b1b1b1-0000-4000-8000-0000000000c1', '2025-01-01'),
  ('b1b1b1b1-0000-4000-8000-000000000008', 'pgTAP Pool Z',  'NCR',   'Pgtap City', 'b1b1b1b1-0000-4000-8000-0000000000c1', '2025-01-01');
insert into public.detachments (id, name, area, city, client_id, start_date, is_main_office) values
  ('b1b1b1b1-0000-4000-8000-000000000006', 'pgTAP Pool HQ', 'NCR', 'Pgtap City', 'b1b1b1b1-0000-4000-8000-0000000000c1', '2025-01-01', true);
insert into public.detachments (id, name, area, city, client_id, start_date, status, end_date) values
  ('b1b1b1b1-0000-4000-8000-000000000005', 'pgTAP Pool T terminated', 'NCR', 'Pgtap City', 'b1b1b1b1-0000-4000-8000-0000000000c1',
   '2025-01-01', 'terminated', public.detachment_today_pht() - 1),
  ('b1b1b1b1-0000-4000-8000-000000000009', 'pgTAP Pool M2 terminated', 'NCR', 'Pgtap City', 'b1b1b1b1-0000-4000-8000-0000000000c1',
   '2025-01-01', 'terminated', public.detachment_today_pht() - 3);
-- S2 is born terminated under the terminated M2 (a terminated sub under a terminated main is a legal resting state).
insert into public.detachments (id, name, area, city, client_id, start_date, status, end_date, parent_detachment_id) values
  ('b1b1b1b1-0000-4000-8000-000000000010', 'pgTAP Pool S2 terminated', 'NCR', 'Pgtap City', 'b1b1b1b1-0000-4000-8000-0000000000c1',
   '2025-01-01', 'terminated', public.detachment_today_pht() - 3, 'b1b1b1b1-0000-4000-8000-000000000009');

-- PM main (uuid sorts BEFORE its sub PS) and RS sub (uuid sorts BEFORE its main RM), for the bulk status order (#23, #24).
insert into public.detachments (id, name, area, city, client_id, start_date) values
  ('b1b1b1b1-0000-4000-8000-000000000033', 'pgTAP Pool PM', 'NCR', 'Pgtap City', 'b1b1b1b1-0000-4000-8000-0000000000c1', '2025-01-01');
insert into public.detachments (id, name, area, city, client_id, start_date, parent_detachment_id) values
  ('b1b1b1b1-0000-4000-8000-000000000034', 'pgTAP Pool PS', 'NCR', 'Pgtap City', 'b1b1b1b1-0000-4000-8000-0000000000c1', '2025-01-01', 'b1b1b1b1-0000-4000-8000-000000000033');
insert into public.detachments (id, name, area, city, client_id, start_date, status, end_date) values
  ('b1b1b1b1-0000-4000-8000-000000000050', 'pgTAP Pool RM terminated', 'NCR', 'Pgtap City', 'b1b1b1b1-0000-4000-8000-0000000000c1', '2025-01-01', 'terminated', public.detachment_today_pht() - 3);
insert into public.detachments (id, name, area, city, client_id, start_date, status, end_date, parent_detachment_id) values
  ('b1b1b1b1-0000-4000-8000-000000000049', 'pgTAP Pool RS terminated', 'NCR', 'Pgtap City', 'b1b1b1b1-0000-4000-8000-0000000000c1', '2025-01-01', 'terminated', public.detachment_today_pht() - 3, 'b1b1b1b1-0000-4000-8000-000000000050');
-- EM: a main that has expired by time, with a LIVE sub ES under it — a state the trigger itself refuses to create, so the fixture is
-- built with the trigger switched off (and back on straight after), all inside this rolled-back transaction (#25).
-- (the deferred store-group constraint triggers queued by the inserts above must run before ALTER TABLE is allowed)
set constraints all immediate;
alter table public.detachments disable trigger trg_detachments_pool_integrity;
insert into public.detachments (id, name, area, city, client_id, start_date, status, end_date) values
  ('b1b1b1b1-0000-4000-8000-000000000065', 'pgTAP Pool EM expired', 'NCR', 'Pgtap City', 'b1b1b1b1-0000-4000-8000-0000000000c1', '2025-01-01', 'terminated', public.detachment_today_pht() - 5);
insert into public.detachments (id, name, area, city, client_id, start_date, parent_detachment_id) values
  ('b1b1b1b1-0000-4000-8000-000000000066', 'pgTAP Pool ES live under expired', 'NCR', 'Pgtap City', 'b1b1b1b1-0000-4000-8000-0000000000c1', '2025-01-01', 'b1b1b1b1-0000-4000-8000-000000000065');
alter table public.detachments enable trigger trg_detachments_pool_integrity;

-- Undo fixtures (#28, #29). UA1/UA2: live pairs that get bulk-ENDED and then undone. UB1/UB2: terminated pairs that get bulk-REACTIVATED
-- and then undone. In "...1" the main's uuid sorts first, in "...2" the sub's does. Undo restores one row per iteration, so a plain
-- detachment_id order breaks exactly the "wrong" combinations: restoring live with the sub first (parentNotLive) and restoring
-- terminated with the main first (mainEnds).
insert into public.detachments (id, name, area, city, client_id, start_date) values
  ('b1b1b1b1-0000-4000-8000-000000000081', 'pgTAP Pool UA1 main', 'NCR', 'Pgtap City', 'b1b1b1b1-0000-4000-8000-0000000000c1', '2025-01-01'),
  ('b1b1b1b1-0000-4000-8000-000000000098', 'pgTAP Pool UA2 main', 'NCR', 'Pgtap City', 'b1b1b1b1-0000-4000-8000-0000000000c1', '2025-01-01');
insert into public.detachments (id, name, area, city, client_id, start_date, parent_detachment_id) values
  ('b1b1b1b1-0000-4000-8000-000000000082', 'pgTAP Pool UA1 sub', 'NCR', 'Pgtap City', 'b1b1b1b1-0000-4000-8000-0000000000c1', '2025-01-01', 'b1b1b1b1-0000-4000-8000-000000000081'),
  ('b1b1b1b1-0000-4000-8000-000000000097', 'pgTAP Pool UA2 sub', 'NCR', 'Pgtap City', 'b1b1b1b1-0000-4000-8000-0000000000c1', '2025-01-01', 'b1b1b1b1-0000-4000-8000-000000000098');
insert into public.detachments (id, name, area, city, client_id, start_date, status, end_date) values
  ('b1b1b1b1-0000-4000-8000-000000000113', 'pgTAP Pool UB1 main terminated', 'NCR', 'Pgtap City', 'b1b1b1b1-0000-4000-8000-0000000000c1', '2025-01-01', 'terminated', public.detachment_today_pht() - 3),
  ('b1b1b1b1-0000-4000-8000-000000000130', 'pgTAP Pool UB2 main terminated', 'NCR', 'Pgtap City', 'b1b1b1b1-0000-4000-8000-0000000000c1', '2025-01-01', 'terminated', public.detachment_today_pht() - 3);
insert into public.detachments (id, name, area, city, client_id, start_date, status, end_date, parent_detachment_id) values
  ('b1b1b1b1-0000-4000-8000-000000000114', 'pgTAP Pool UB1 sub terminated', 'NCR', 'Pgtap City', 'b1b1b1b1-0000-4000-8000-0000000000c1', '2025-01-01', 'terminated', public.detachment_today_pht() - 3, 'b1b1b1b1-0000-4000-8000-000000000113'),
  ('b1b1b1b1-0000-4000-8000-000000000129', 'pgTAP Pool UB2 sub terminated', 'NCR', 'Pgtap City', 'b1b1b1b1-0000-4000-8000-0000000000c1', '2025-01-01', 'terminated', public.detachment_today_pht() - 3, 'b1b1b1b1-0000-4000-8000-000000000130');

-- ===== as the active admin ===============================================================================================
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"b1b1b1b1-0000-4000-8000-0000000000a1","role":"authenticated"}', true);

-- 1. Link S under M.
select lives_ok($$ update public.detachments set parent_detachment_id = 'b1b1b1b1-0000-4000-8000-000000000001'
                    where id = 'b1b1b1b1-0000-4000-8000-000000000002' $$,
                '#1 an admin links a live sub under a live main of the same company and area');
select is((select parent_detachment_id from public.detachments where id = 'b1b1b1b1-0000-4000-8000-000000000002'),
          'b1b1b1b1-0000-4000-8000-000000000001'::uuid, '#1 the link really landed');

-- 2. Its own parent. The trigger fires before the CHECK detachments_parent_not_self, and both raise 23514.
select throws_ok($$ update public.detachments set parent_detachment_id = 'b1b1b1b1-0000-4000-8000-000000000002'
                     where id = 'b1b1b1b1-0000-4000-8000-000000000002' $$,
                 '23514', 'A detachment can''t be its own main detachment.', '#2 a detachment cannot be its own main');

-- 3. A new detachment under a sub (S is a sub since #1): one level only.
select throws_ok($$ insert into public.detachments (id, name, area, city, client_id, start_date, parent_detachment_id)
                     values ('b1b1b1b1-0000-4000-8000-000000000011', 'pgTAP Pool N1', 'NCR', 'Pgtap City',
                             'b1b1b1b1-0000-4000-8000-0000000000c1', '2025-01-01', 'b1b1b1b1-0000-4000-8000-000000000002') $$,
                 '23514', 'The chosen main detachment is itself a sub-detachment — pick its main detachment instead.',
                 '#3 the chosen main cannot itself be a sub');

-- 4-6. Wrong company, wrong area, the main office.
select throws_ok($$ update public.detachments set parent_detachment_id = 'b1b1b1b1-0000-4000-8000-000000000003'
                     where id = 'b1b1b1b1-0000-4000-8000-000000000007' $$,
                 '23514', 'A sub-detachment must have the same company and area as its main detachment.', '#4 a different company is refused');
select throws_ok($$ update public.detachments set parent_detachment_id = 'b1b1b1b1-0000-4000-8000-000000000004'
                     where id = 'b1b1b1b1-0000-4000-8000-000000000007' $$,
                 '23514', 'A sub-detachment must have the same company and area as its main detachment.', '#5 a different area is refused');
select throws_ok($$ update public.detachments set parent_detachment_id = 'b1b1b1b1-0000-4000-8000-000000000006'
                     where id = 'b1b1b1b1-0000-4000-8000-000000000007' $$,
                 '23514', 'The Eaglewatch main office can''t be part of a main/sub group.', '#6 the main office cannot be a main');

-- 7. M already has a sub (S): it cannot become a sub itself.
select throws_ok($$ update public.detachments set parent_detachment_id = 'b1b1b1b1-0000-4000-8000-000000000008'
                     where id = 'b1b1b1b1-0000-4000-8000-000000000001' $$,
                 '23514', 'This detachment has its own sub-detachments, so it can''t become a sub-detachment.', '#7 a main with subs cannot become a sub');

-- 8. A main with a sub cannot change company.
select throws_ok($$ update public.detachments set client_id = 'b1b1b1b1-0000-4000-8000-0000000000c2'
                     where id = 'b1b1b1b1-0000-4000-8000-000000000001' $$,
                 '23514', 'Unlink this detachment''s sub-detachments before changing its company or area.', '#8 a main with subs cannot change company');

-- 9. Ending the main while a sub is live.
select throws_ok($$ update public.detachments set status = 'terminated', end_date = public.detachment_today_pht()
                     where id = 'b1b1b1b1-0000-4000-8000-000000000001' $$,
                 '23514', 'Terminate or unlink its live sub-detachments before ending this main detachment.', '#9 a main with a live sub cannot end');

-- 10-11. A live sub under a terminated main: on INSERT, and by re-parenting an unlinked store.
select throws_ok($$ insert into public.detachments (id, name, area, city, client_id, start_date, parent_detachment_id)
                     values ('b1b1b1b1-0000-4000-8000-000000000012', 'pgTAP Pool N2', 'NCR', 'Pgtap City',
                             'b1b1b1b1-0000-4000-8000-0000000000c1', '2025-01-01', 'b1b1b1b1-0000-4000-8000-000000000005') $$,
                 '23514', 'A live sub-detachment needs a live main detachment — reactivate the main detachment first, or unlink it.',
                 '#10 creating an operational sub under a terminated main is refused');
select throws_ok($$ update public.detachments set parent_detachment_id = 'b1b1b1b1-0000-4000-8000-000000000005'
                     where id = 'b1b1b1b1-0000-4000-8000-000000000008' $$,
                 '23514', 'A live sub-detachment needs a live main detachment — reactivate the main detachment first, or unlink it.',
                 '#11 linking an operational store under a terminated main is refused');

-- 12. Wind the group down in the right order: the sub first, then the main (no live sub is left).
select lives_ok($$ select * from public.set_detachment_status(array['b1b1b1b1-0000-4000-8000-000000000002']::uuid[],
                          'terminated', public.detachment_today_pht(), null, null, null);
                   select * from public.set_detachment_status(array['b1b1b1b1-0000-4000-8000-000000000001']::uuid[],
                          'terminated', public.detachment_today_pht(), null, null, null) $$,
                '#12 terminating the sub and then its main goes through the status RPC');
select results_eq($$ select id::text, status from public.detachments
                      where id in ('b1b1b1b1-0000-4000-8000-000000000001', 'b1b1b1b1-0000-4000-8000-000000000002') order by id $$,
                  $$ values ('b1b1b1b1-0000-4000-8000-000000000001'::text, 'terminated'::text),
                            ('b1b1b1b1-0000-4000-8000-000000000002'::text, 'terminated'::text) $$,
                  '#12 both really ended');

-- 13. Ordering regression: reactivating a sub (status-only UPDATE) while its main is still terminated. The termination guard
-- clears the sub's past end_date first, which only helps if this trigger runs AFTER it; with the old order the stale past
-- end_date made the sub look "not live" and it slipped through.
select throws_ok($$ select * from public.set_detachment_status(array['b1b1b1b1-0000-4000-8000-000000000010']::uuid[],
                          'operational', null, 'mistake', null, 'terminated') $$,
                 '23514', 'A live sub-detachment needs a live main detachment — reactivate the main detachment first, or unlink it.',
                 '#13 reactivating a sub under a still-terminated main is refused');
select results_eq($$ select status, end_date is not null from public.detachments where id = 'b1b1b1b1-0000-4000-8000-000000000010' $$,
                  $$ values ('terminated'::text, true) $$, '#13 the refused reactivation changed nothing');

-- 14. Deleting a main that still has a sub: the self-FK refuses.
select throws_ok($$ delete from public.detachments where id = 'b1b1b1b1-0000-4000-8000-000000000001' $$,
                 '23503', null, '#14 deleting a main with a linked sub fails on the foreign key');
select is((select count(*)::int from public.detachments where id = 'b1b1b1b1-0000-4000-8000-000000000001'), 1,
          '#14 the main is still there');

-- 15-16. The main office: at most one, and never a main.
select throws_ok($$ update public.detachments set is_main_office = true where id = 'b1b1b1b1-0000-4000-8000-000000000003' $$,
                 '23505', null, '#15 a second main office violates the unique index');
select throws_ok($$ update public.detachments set is_main_office = true where id = 'b1b1b1b1-0000-4000-8000-000000000001' $$,
                 '23514', 'The Eaglewatch main office can''t be part of a main/sub group.', '#16 a main with subs cannot become the main office');

-- 17. The delete preflight sees the self-FK (it runs as service_role on the admin client).
reset role;
select set_config('request.jwt.claims', '', true);
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select results_eq($$ select count(*)::int from public.detachment_dependents('b1b1b1b1-0000-4000-8000-000000000001')
                      where referencing_table = 'detachments' $$,
                  $$ values (1) $$, '#17 detachment_dependents(main) reports the sub through the self-FK');

-- ===== rows 18-21 as the privileged fixture connection ====================================================================
reset role;
select set_config('request.jwt.claims', '', true);
select lives_ok($$ insert into public.detachment_coverage_health (detachment_id, authorized, on_duty, health, pooled_into_detachment_id)
                    values ('b1b1b1b1-0000-4000-8000-000000000002', 2, 1, 'pooled', 'b1b1b1b1-0000-4000-8000-000000000001') $$,
                '#18 a pooled coverage-health row names its main');
select throws_ok($$ insert into public.detachment_coverage_health (detachment_id, authorized, on_duty, health, pooled_into_detachment_id)
                     values ('b1b1b1b1-0000-4000-8000-000000000007', 2, 1, 'pooled', null) $$,
                 '23514', null, '#19 health = pooled without a main is refused');
-- The shape CHECK is ONE-WAY (health <> 'pooled' OR pooled_into IS NOT NULL): a non-pooled row may carry a stale pooled_into, so the
-- previous refresh code (which never writes pooled_into_detachment_id) keeps working after "revert the code, keep the migration".
select lives_ok($$ insert into public.detachment_coverage_health (detachment_id, authorized, on_duty, health, pooled_into_detachment_id)
                    values ('b1b1b1b1-0000-4000-8000-000000000008', 2, 1, 'green', 'b1b1b1b1-0000-4000-8000-000000000001') $$,
                '#20 a non-pooled health row may still carry a pooled_into (one-way CHECK)');
select lives_ok($$ insert into public.detachment_coverage_health (detachment_id, authorized, on_duty, health, computed_at)
                    values ('b1b1b1b1-0000-4000-8000-000000000002', 3, 3, 'green', now())
                    on conflict (detachment_id) do update
                      set authorized = excluded.authorized, on_duty = excluded.on_duty, health = excluded.health, computed_at = excluded.computed_at $$,
                '#20b the previous refresh code''s upsert on a row that was pooled (pooled_into left set) goes through');
select lives_ok($$ update public.detachments set duty_ds_start = '08:00' where id = 'b1b1b1b1-0000-4000-8000-000000000002' $$,
                '#21 an unrelated column update goes through (the trigger skips irrelevant updates)');
select is((select duty_ds_start::text from public.detachments where id = 'b1b1b1b1-0000-4000-8000-000000000002'), '08:00:00',
          '#21 the unrelated update landed');

-- ===== row 22 as the active admin =========================================================================================
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"b1b1b1b1-0000-4000-8000-0000000000a1","role":"authenticated"}', true);
-- The right order: reactivate the main first, then its sub.
select lives_ok($$ select * from public.set_detachment_status(array['b1b1b1b1-0000-4000-8000-000000000009']::uuid[],
                          'operational', null, 'mistake', null, 'terminated');
                   select * from public.set_detachment_status(array['b1b1b1b1-0000-4000-8000-000000000010']::uuid[],
                          'operational', null, 'mistake', null, 'terminated') $$,
                '#22 reactivating the main and then its sub goes through');
select results_eq($$ select status, end_date from public.detachments where id = 'b1b1b1b1-0000-4000-8000-000000000010' $$,
                  $$ values ('operational'::text, null::date) $$, '#22 the sub is operational with no end date');
select results_eq($$ select status, end_date from public.detachments where id = 'b1b1b1b1-0000-4000-8000-000000000009' $$,
                  $$ values ('operational'::text, null::date) $$, '#22 the main is operational with no end date');

-- 23. Bulk END: a main and its sub in ONE call. The main's uuid sorts first, so a plain ORDER BY d.id would end the main while its sub
-- is still live (mainEnds); the RPC ends subs first.
select lives_ok($$ select * from public.set_detachment_status(array['b1b1b1b1-0000-4000-8000-000000000033', 'b1b1b1b1-0000-4000-8000-000000000034']::uuid[],
                          'terminated', public.detachment_today_pht(), null, null, null) $$,
                '#23 ending a main and its sub in one bulk call works even when the main''s uuid sorts first');
select results_eq($$ select id::text, status from public.detachments where id in ('b1b1b1b1-0000-4000-8000-000000000033', 'b1b1b1b1-0000-4000-8000-000000000034') order by id $$,
                  $$ values ('b1b1b1b1-0000-4000-8000-000000000033'::text, 'terminated'::text), ('b1b1b1b1-0000-4000-8000-000000000034'::text, 'terminated'::text) $$,
                  '#23 both really ended');

-- 24. Bulk REACTIVATE: the sub's uuid sorts first, so a plain ORDER BY d.id would reactivate the sub under a still-terminated main
-- (parentNotLive); the RPC brings mains back first.
select lives_ok($$ select * from public.set_detachment_status(array['b1b1b1b1-0000-4000-8000-000000000050', 'b1b1b1b1-0000-4000-8000-000000000049']::uuid[],
                          'operational', null, 'mistake', null, 'terminated') $$,
                '#24 reactivating a main and its sub in one bulk call works even when the sub''s uuid sorts first');
select results_eq($$ select id::text, status, end_date from public.detachments where id in ('b1b1b1b1-0000-4000-8000-000000000050', 'b1b1b1b1-0000-4000-8000-000000000049') order by id $$,
                  $$ values ('b1b1b1b1-0000-4000-8000-000000000049'::text, 'operational'::text, null::date), ('b1b1b1b1-0000-4000-8000-000000000050'::text, 'operational'::text, null::date) $$,
                  '#24 both are operational with no end date');

-- 25. The trigger's early return: an UPDATE that names watched columns but changes none of them must not re-judge the row. ES is a
-- live sub under an expired main (fixture above); judging it would raise parentNotLive.
select lives_ok($$ update public.detachments set status = status, client_id = client_id where id = 'b1b1b1b1-0000-4000-8000-000000000066' $$,
                '#25 a no-change update of watched columns is skipped by the trigger (early return)');
select is((select status || '/' || parent_detachment_id::text from public.detachments where id = 'b1b1b1b1-0000-4000-8000-000000000066'),
          'operational/' || 'b1b1b1b1-0000-4000-8000-000000000065', '#25 the row is untouched');

-- 26-27. Untested refusals: a parent that does not exist, and a sub made the main office.
select throws_ok($$ insert into public.detachments (id, name, area, city, client_id, start_date, parent_detachment_id)
                     values ('b1b1b1b1-0000-4000-8000-000000000019', 'pgTAP Pool N3', 'NCR', 'Pgtap City', 'b1b1b1b1-0000-4000-8000-0000000000c1', '2025-01-01', 'b1b1b1b1-0000-4000-8000-000000000255') $$,
                 '23503', 'The chosen main detachment no longer exists.', '#26 a parent that does not exist is refused');
select throws_ok($$ update public.detachments set is_main_office = true where id = 'b1b1b1b1-0000-4000-8000-000000000002' $$,
                 '23514', 'The Eaglewatch main office can''t be part of a main/sub group.', '#27 a sub cannot be made the main office');

-- 28. Undo a bulk END of a main + sub. After the undo both are live again. The restore must bring the main back before its sub.

-- 28a. SUB uuid sorts first — a plain detachment_id order restores the sub under a still-terminated main (parentNotLive).
select set_config('pgtap.batch_28a', (select b.batch_id::text from public.set_detachment_status(array['b1b1b1b1-0000-4000-8000-000000000098', 'b1b1b1b1-0000-4000-8000-000000000097']::uuid[],
                    'terminated', public.detachment_today_pht(), null, null, null) b), true);
select lives_ok($$ select * from public.undo_detachment_status_batch(current_setting('pgtap.batch_28a')::uuid) $$,
                '#28a undoing a bulk end works when the sub''s uuid sorts first');
select results_eq($$ select id::text, status, end_date from public.detachments where id in ('b1b1b1b1-0000-4000-8000-000000000098', 'b1b1b1b1-0000-4000-8000-000000000097') order by id $$,
                  $$ values ('b1b1b1b1-0000-4000-8000-000000000097'::text, 'operational'::text, null::date), ('b1b1b1b1-0000-4000-8000-000000000098'::text, 'operational'::text, null::date) $$,
                  '28a both are live again after the undo');

-- 28b. MAIN uuid sorts first (already worked; kept so both orders stay proven).
select set_config('pgtap.batch_28b', (select b.batch_id::text from public.set_detachment_status(array['b1b1b1b1-0000-4000-8000-000000000081', 'b1b1b1b1-0000-4000-8000-000000000082']::uuid[],
                    'terminated', public.detachment_today_pht(), null, null, null) b), true);
select lives_ok($$ select * from public.undo_detachment_status_batch(current_setting('pgtap.batch_28b')::uuid) $$,
                '#28b undoing a bulk end works when the main''s uuid sorts first');
select results_eq($$ select id::text, status, end_date from public.detachments where id in ('b1b1b1b1-0000-4000-8000-000000000081', 'b1b1b1b1-0000-4000-8000-000000000082') order by id $$,
                  $$ values ('b1b1b1b1-0000-4000-8000-000000000081'::text, 'operational'::text, null::date), ('b1b1b1b1-0000-4000-8000-000000000082'::text, 'operational'::text, null::date) $$,
                  '28b both are live again after the undo');

-- 29. Undo a bulk REACTIVATION of a terminated main + sub. After the undo both are terminated again. The sub must be ended first.

-- 29a. MAIN uuid sorts first — a plain detachment_id order ends the main while its sub is still live (mainEnds).
select set_config('pgtap.batch_29a', (select b.batch_id::text from public.set_detachment_status(array['b1b1b1b1-0000-4000-8000-000000000113', 'b1b1b1b1-0000-4000-8000-000000000114']::uuid[],
                    'operational', null, 'mistake', null, 'terminated') b), true);
select lives_ok($$ select * from public.undo_detachment_status_batch(current_setting('pgtap.batch_29a')::uuid) $$,
                '#29a undoing a bulk reactivation works when the main''s uuid sorts first');
select results_eq($$ select id::text, status, end_date = public.detachment_today_pht() - 3 from public.detachments where id in ('b1b1b1b1-0000-4000-8000-000000000113', 'b1b1b1b1-0000-4000-8000-000000000114') order by id $$,
                  $$ values ('b1b1b1b1-0000-4000-8000-000000000113'::text, 'terminated'::text, true), ('b1b1b1b1-0000-4000-8000-000000000114'::text, 'terminated'::text, true) $$,
                  '29a both are terminated again, with their original end date');

-- 29b. SUB uuid sorts first (already worked; kept so both orders stay proven).
select set_config('pgtap.batch_29b', (select b.batch_id::text from public.set_detachment_status(array['b1b1b1b1-0000-4000-8000-000000000130', 'b1b1b1b1-0000-4000-8000-000000000129']::uuid[],
                    'operational', null, 'mistake', null, 'terminated') b), true);
select lives_ok($$ select * from public.undo_detachment_status_batch(current_setting('pgtap.batch_29b')::uuid) $$,
                '#29b undoing a bulk reactivation works when the sub''s uuid sorts first');
select results_eq($$ select id::text, status, end_date = public.detachment_today_pht() - 3 from public.detachments where id in ('b1b1b1b1-0000-4000-8000-000000000130', 'b1b1b1b1-0000-4000-8000-000000000129') order by id $$,
                  $$ values ('b1b1b1b1-0000-4000-8000-000000000129'::text, 'terminated'::text, true), ('b1b1b1b1-0000-4000-8000-000000000130'::text, 'terminated'::text, true) $$,
                  '29b both are terminated again, with their original end date');

-- ===== the trigger exists, in the right place =============================================================================
reset role;
select set_config('request.jwt.claims', '', true);
select is((select string_agg(tgname::text, ', ' order by tgname::text collate "C") from pg_trigger
            where tgrelid = 'public.detachments'::regclass and not tgisinternal
              and tgname in ('detachments_termination_guard', 'trg_detachments_guard_sa_columns', 'trg_detachments_pool_integrity')),
          'detachments_termination_guard, trg_detachments_guard_sa_columns, trg_detachments_pool_integrity',
          'pool integrity sorts after the termination guard and the SA column guard (BEFORE triggers fire alphabetically)');
select is((select pg_get_constraintdef(oid) from pg_constraint
            where conrelid = 'public.detachment_coverage_health'::regclass and conname = 'detachment_coverage_health_health_check'),
          'CHECK ((health = ANY (ARRAY[''green''::text, ''amber''::text, ''red''::text, ''grey''::text, ''pooled''::text])))',
          'the health CHECK was swapped, not duplicated');
select is((select count(*)::int from pg_constraint
            where conrelid = 'public.detachment_coverage_health'::regclass and contype = 'c' and pg_get_constraintdef(oid) like '%health%'
              and pg_get_constraintdef(oid) not like '%pooled_into%'), 1,
          'exactly one health CHECK is left (the original unnamed one is gone)');

-- ===== grouping dismissals (20261012120200): detachment_grouping_dismissals + dismiss_grouping_pair ==========================
-- GM / GS: a live client-A NCR main and its "ADHOC" twin; GX: a live client-B store. SA: an active non-admin.
reset role;
select set_config('request.jwt.claims', '', true);
insert into auth.users (id, email, aud, role) values
  ('b1b1b1b1-0000-4000-8000-0000000000a2', 'pgtap-pool-sa@pgtap.invalid', 'authenticated', 'authenticated');
update public.profiles set roles = array['sa'], status = 'active' where id = 'b1b1b1b1-0000-4000-8000-0000000000a2';
insert into public.detachments (id, name, area, city, client_id, start_date) values
  ('b1b1b1b1-0000-4000-8000-000000000201', 'pgTAP Grp Main',      'NCR', 'Pgtap City', 'b1b1b1b1-0000-4000-8000-0000000000c1', '2025-01-01'),
  ('b1b1b1b1-0000-4000-8000-000000000202', 'pgTAP Grp Main ADHOC', 'NCR', 'Pgtap City', 'b1b1b1b1-0000-4000-8000-0000000000c1', '2025-01-01'),
  ('b1b1b1b1-0000-4000-8000-000000000203', 'pgTAP Grp Other',      'NCR', 'Pgtap City', 'b1b1b1b1-0000-4000-8000-0000000000c2', '2025-01-01');
-- GL: a client-A NCR store ALREADY linked under GM (a sub), for the already-linked refusals (#G5b, #G5c).
insert into public.detachments (id, name, area, city, client_id, start_date, parent_detachment_id) values
  ('b1b1b1b1-0000-4000-8000-000000000204', 'pgTAP Grp Linked ADHOC', 'NCR', 'Pgtap City', 'b1b1b1b1-0000-4000-8000-0000000000c1', '2025-01-01', 'b1b1b1b1-0000-4000-8000-000000000201');
-- A seeded dismissal (privileged connection) for the read-policy rows. It is a different pair from the RPC rows below.
insert into public.detachment_grouping_dismissals (main_id, sub_id, main_name, sub_name, note) values
  ('b1b1b1b1-0000-4000-8000-000000000201', 'b1b1b1b1-0000-4000-8000-000000000203', 'pgTAP Grp Main', 'pgTAP Grp Other', 'seeded');

-- G1. An active admin can read the ledger.
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"b1b1b1b1-0000-4000-8000-0000000000a1","role":"authenticated"}', true);
select is((select count(*)::int from public.detachment_grouping_dismissals), 1, '#G1 an active admin reads the grouping dismissals');
-- G2. An active non-admin (SA) reads nothing: the table is RLS-closed for them.
select set_config('request.jwt.claims', '{"sub":"b1b1b1b1-0000-4000-8000-0000000000a2","role":"authenticated"}', true);
select is((select count(*)::int from public.detachment_grouping_dismissals), 0, '#G2 an SA reads 0 grouping dismissals');
-- G3. Not even an admin session can write the table directly (SELECT is the only grant; writes are service-role only).
select set_config('request.jwt.claims', '{"sub":"b1b1b1b1-0000-4000-8000-0000000000a1","role":"authenticated"}', true);
select throws_ok($$ insert into public.detachment_grouping_dismissals (main_id, sub_id, main_name, sub_name)
                     values ('b1b1b1b1-0000-4000-8000-000000000202', 'b1b1b1b1-0000-4000-8000-000000000201', 'x', 'y') $$,
                 '42501', null, '#G3 an admin session cannot insert into the ledger directly');
-- G4. ... nor call the dismiss function (service_role only).
select throws_ok($$ select * from public.dismiss_grouping_pair('b1b1b1b1-0000-4000-8000-000000000201', 'b1b1b1b1-0000-4000-8000-000000000202',
                     'pgTAP Grp Main', 'pgTAP Grp Main ADHOC', null, 'b1b1b1b1-0000-4000-8000-0000000000a1') $$,
                 '42501', null, '#G4 an admin session cannot call dismiss_grouping_pair');

-- The RPC, as the service role (the server action's admin client).
reset role;
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
-- G5. A stale name is refused (the page showed a name that has since changed).
select throws_ok($$ select * from public.dismiss_grouping_pair('b1b1b1b1-0000-4000-8000-000000000201', 'b1b1b1b1-0000-4000-8000-000000000202',
                     'pgTAP Grp Main', 'pgTAP Grp Main ADHOC OLD', null, 'b1b1b1b1-0000-4000-8000-0000000000a1') $$,
                 'P0001', 'stale_snapshot: a detachment was renamed or changed since the page loaded',
                 '#G5 dismiss_grouping_pair refuses a stale name');
-- G5b. A sub that has been linked since the page loaded is refused ...
select throws_ok($$ select * from public.dismiss_grouping_pair('b1b1b1b1-0000-4000-8000-000000000201', 'b1b1b1b1-0000-4000-8000-000000000204',
                     'pgTAP Grp Main', 'pgTAP Grp Linked ADHOC', null, 'b1b1b1b1-0000-4000-8000-0000000000a1') $$,
                 'P0001', 'stale_snapshot: a detachment was renamed or changed since the page loaded',
                 '#G5b dismiss_grouping_pair refuses a sub that is already linked');
-- G5c. ... and so is a "main" that is itself a sub.
select throws_ok($$ select * from public.dismiss_grouping_pair('b1b1b1b1-0000-4000-8000-000000000204', 'b1b1b1b1-0000-4000-8000-000000000202',
                     'pgTAP Grp Linked ADHOC', 'pgTAP Grp Main ADHOC', null, 'b1b1b1b1-0000-4000-8000-0000000000a1') $$,
                 'P0001', 'stale_snapshot: a detachment was renamed or changed since the page loaded',
                 '#G5c dismiss_grouping_pair refuses a main that is itself a sub');
-- G6. A pair across two companies is refused (the matcher never suggests it, and the function pins the shape).
select throws_ok($$ select * from public.dismiss_grouping_pair('b1b1b1b1-0000-4000-8000-000000000201', 'b1b1b1b1-0000-4000-8000-000000000203',
                     'pgTAP Grp Main', 'pgTAP Grp Other', null, 'b1b1b1b1-0000-4000-8000-0000000000a1') $$,
                 'P0001', 'stale_snapshot: a detachment was renamed or changed since the page loaded',
                 '#G6 dismiss_grouping_pair refuses a pair from different companies');
-- G7. The right names write exactly one row ...
select is((select count(*)::int from public.dismiss_grouping_pair('b1b1b1b1-0000-4000-8000-000000000201', 'b1b1b1b1-0000-4000-8000-000000000202',
                     'pgTAP Grp Main', 'pgTAP Grp Main ADHOC', 'first', 'b1b1b1b1-0000-4000-8000-0000000000a1')), 1,
          '#G7 dismiss_grouping_pair writes the row and returns it');
-- G8. ... a second identical call changes nothing and returns no row (first review wins: the note survives).
select is((select count(*)::int from public.dismiss_grouping_pair('b1b1b1b1-0000-4000-8000-000000000201', 'b1b1b1b1-0000-4000-8000-000000000202',
                     'pgTAP Grp Main', 'pgTAP Grp Main ADHOC', 'second', 'b1b1b1b1-0000-4000-8000-0000000000a1')), 0,
          '#G8 a repeat under the same names returns no row');
select is((select note from public.detachment_grouping_dismissals
            where main_id = 'b1b1b1b1-0000-4000-8000-000000000201' and sub_id = 'b1b1b1b1-0000-4000-8000-000000000202'), 'first',
          '#G8 the first review''s note is kept');
-- G9. A pair can't be its own twin (CHECK), checked as the privileged connection.
reset role;
select throws_ok($$ insert into public.detachment_grouping_dismissals (main_id, sub_id, main_name, sub_name)
                     values ('b1b1b1b1-0000-4000-8000-000000000201', 'b1b1b1b1-0000-4000-8000-000000000201', 'x', 'x') $$,
                 '23514', null, '#G9 a detachment can''t be dismissed as its own sub');
-- G10. Deleting the sub detachment cascades to its dismissal.
delete from public.detachments where id = 'b1b1b1b1-0000-4000-8000-000000000202';
select is((select count(*)::int from public.detachment_grouping_dismissals where sub_id = 'b1b1b1b1-0000-4000-8000-000000000202'), 0,
          '#G10 deleting a detachment deletes its grouping dismissals');

select * from finish();
rollback;
