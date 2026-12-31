-- Proof for public.set_guard_slot / public.move_guard_slot (#2147; supabase/migrations/20261212100000_guard_slot_atomic_writes.sql),
-- executed as the real session roles (`set local role` + request.jwt.claims), never as the privileged connection.
-- Run by `supabase test db`. Both functions are SECURITY INVOKER, so the EXISTING row-level security on branch_guard_slots /
-- guard_slot_history decides who may write; this file proves that stays true, that a refused write is a 42501 (never a quiet
-- "unchanged"), that slot + history commit together, and the compare-and-swap results the server actions rely on.
--
-- The two-session lock races live in scripts/sql-arms/20261212100000-guard-slot-atomic-race.mjs (one session cannot prove locking).
-- history rows share one changed_at (now() is the transaction start), so they are counted by content, never ordered.
-- Synthetic fixtures only (.invalid addresses, fixed UUIDs); everything rolls back.
begin;
create extension if not exists pgtap with schema extensions;
select plan(89);

-- ---- fixtures, created as the privileged connection ------------------------------------------------------------------
insert into auth.users (id, email, aud, role) values
  ('a0a0a0a0-0000-4000-8000-0000000000a1', 'pgtap-admin@pgtap.invalid',          'authenticated', 'authenticated'),
  ('a0a0a0a0-0000-4000-8000-0000000000b1', 'pgtap-sa@pgtap.invalid',             'authenticated', 'authenticated'),
  ('a0a0a0a0-0000-4000-8000-0000000000c1', 'pgtap-sa-linked@pgtap.invalid',      'authenticated', 'authenticated'),
  ('a0a0a0a0-0000-4000-8000-0000000000d1', 'pgtap-sa-head@pgtap.invalid',        'authenticated', 'authenticated'),
  ('a0a0a0a0-0000-4000-8000-0000000000e1', 'pgtap-admin-inactive@pgtap.invalid', 'authenticated', 'authenticated'),
  ('a0a0a0a0-0000-4000-8000-0000000000f1', 'pgtap-plain@pgtap.invalid',          'authenticated', 'authenticated');
update public.profiles set roles = array['admin'], status = 'active'   where id = 'a0a0a0a0-0000-4000-8000-0000000000a1';
update public.profiles set roles = array['sa'],    status = 'active'   where id in ('a0a0a0a0-0000-4000-8000-0000000000b1',
                                                                                    'a0a0a0a0-0000-4000-8000-0000000000c1',
                                                                                    'a0a0a0a0-0000-4000-8000-0000000000d1');
update public.profiles set roles = array['admin'], status = 'inactive' where id = 'a0a0a0a0-0000-4000-8000-0000000000e1';
update public.profiles set roles = array['guard'], status = 'active'   where id = 'a0a0a0a0-0000-4000-8000-0000000000f1';

-- C1: supervised by the SA (store D1) and the linked-login SA (store D2). C2: headed by the SA-head only (store D3).
insert into public.clients (id, name) values
  ('c1c1c1c1-0000-4000-8000-000000000001', 'pgTAP Client 1'),
  ('c1c1c1c1-0000-4000-8000-000000000002', 'pgTAP Client 2');
insert into public.detachments (id, name, area, city, client_id, start_date) values
  ('d0d0d0d0-0000-4000-8000-000000000001', 'pgTAP D1', 'NCR', 'Pgtap City', 'c1c1c1c1-0000-4000-8000-000000000001', '2025-01-01'),
  ('d0d0d0d0-0000-4000-8000-000000000002', 'pgTAP D2', 'NCR', 'Pgtap City', 'c1c1c1c1-0000-4000-8000-000000000001', '2025-01-01'),
  ('d0d0d0d0-0000-4000-8000-000000000003', 'pgTAP D3', 'NCR', 'Pgtap City', 'c1c1c1c1-0000-4000-8000-000000000002', '2025-01-01');
insert into public.employees (id, employee_type, user_id, linked_user_ids) values
  ('e1e1e1e1-0000-4000-8000-000000000001', 'sa', 'a0a0a0a0-0000-4000-8000-0000000000b1', '{}'),
  ('e1e1e1e1-0000-4000-8000-000000000002', 'sa', null, array['a0a0a0a0-0000-4000-8000-0000000000c1']::uuid[]),
  ('e1e1e1e1-0000-4000-8000-000000000003', 'sa', 'a0a0a0a0-0000-4000-8000-0000000000d1', '{}'),
  ('e1e1e1e1-0000-4000-8000-000000000011', 'guard', null, '{}'),
  ('e1e1e1e1-0000-4000-8000-000000000012', 'guard', null, '{}');
insert into public.detachment_supervisors (detachment_id, employee_id, position) values
  ('d0d0d0d0-0000-4000-8000-000000000001', 'e1e1e1e1-0000-4000-8000-000000000001', 'Security Assistant'),
  ('d0d0d0d0-0000-4000-8000-000000000002', 'e1e1e1e1-0000-4000-8000-000000000002', 'Security Assistant');
insert into public.sa_client_heads (employee_id, client_id)
values ('e1e1e1e1-0000-4000-8000-000000000003', 'c1c1c1c1-0000-4000-8000-000000000002');

-- Slot fixtures. D1 10-14: the admin move cases (12 is a legacy row: empty name, padded phone). 20-23: the SA's. 25: plain/inactive
-- denials. 40/41-42/50/51/52-53: the ROW_COUNT and atomicity cases. 60-61: the service_role case. D3 1-2: occupied slots the
-- out-of-scope SA is refused on; D3 5 stays empty for the head SA.
insert into public.branch_guard_slots (detachment_id, slot_number, guard_name, guard_phone, employee_id) values
  ('d0d0d0d0-0000-4000-8000-000000000001', 10, 'Mia', '0911', 'e1e1e1e1-0000-4000-8000-000000000011'),
  ('d0d0d0d0-0000-4000-8000-000000000001', 11, 'Noe', '0922', 'e1e1e1e1-0000-4000-8000-000000000012'),
  ('d0d0d0d0-0000-4000-8000-000000000001', 12, '',    ' 0933 ', null),
  ('d0d0d0d0-0000-4000-8000-000000000001', 20, 'S20', '0020', null),
  ('d0d0d0d0-0000-4000-8000-000000000001', 22, 'S22', '0022', null),
  ('d0d0d0d0-0000-4000-8000-000000000001', 25, 'P25', '0025', null),
  ('d0d0d0d0-0000-4000-8000-000000000001', 40, 'R40', '0040', null),
  ('d0d0d0d0-0000-4000-8000-000000000001', 41, 'R41', '0041', null),
  ('d0d0d0d0-0000-4000-8000-000000000001', 51, 'A51', '0051', null),
  ('d0d0d0d0-0000-4000-8000-000000000001', 52, 'A52', '0052', null),
  ('d0d0d0d0-0000-4000-8000-000000000001', 53, 'A53', '0053', null),
  ('d0d0d0d0-0000-4000-8000-000000000001', 60, 'V60', '0060', null),
  ('d0d0d0d0-0000-4000-8000-000000000003', 1, 'Occ3a', '0991', null),
  ('d0d0d0d0-0000-4000-8000-000000000003', 2, 'Occ3b', '0992', null);

-- ===== shape: INVOKER, pinned search_path + lock_timeout, grants ===========================================================
select is((select count(*)::int from pg_proc where oid in ('public.set_guard_slot(uuid,int,text,text,uuid,boolean,uuid,text,text,boolean)'::regprocedure,
            'public.move_guard_slot(uuid,int,int,uuid,text,text,boolean,uuid,text,text)'::regprocedure) and not prosecdef), 2,
          'both functions are SECURITY INVOKER');
select is((select count(*)::int from pg_proc where oid in ('public.set_guard_slot(uuid,int,text,text,uuid,boolean,uuid,text,text,boolean)'::regprocedure,
            'public.move_guard_slot(uuid,int,int,uuid,text,text,boolean,uuid,text,text)'::regprocedure)
            and proconfig @> array['search_path=public, pg_temp', 'lock_timeout=5s']), 2,
          'both functions pin search_path = public, pg_temp and lock_timeout = 5s');
select ok(not has_function_privilege('anon', 'public.set_guard_slot(uuid,int,text,text,uuid,boolean,uuid,text,text,boolean)', 'EXECUTE'), 'anon cannot execute set_guard_slot');
select ok(not has_function_privilege('anon', 'public.move_guard_slot(uuid,int,int,uuid,text,text,boolean,uuid,text,text)', 'EXECUTE'), 'anon cannot execute move_guard_slot');
select ok(has_function_privilege('authenticated', 'public.set_guard_slot(uuid,int,text,text,uuid,boolean,uuid,text,text,boolean)', 'EXECUTE'), 'authenticated can execute set_guard_slot');
select ok(has_function_privilege('authenticated', 'public.move_guard_slot(uuid,int,int,uuid,text,text,boolean,uuid,text,text)', 'EXECUTE'), 'authenticated can execute move_guard_slot');
select ok(has_function_privilege('service_role', 'public.set_guard_slot(uuid,int,text,text,uuid,boolean,uuid,text,text,boolean)', 'EXECUTE')
      and has_function_privilege('service_role', 'public.move_guard_slot(uuid,int,int,uuid,text,text,boolean,uuid,text,text)', 'EXECUTE'),
          'service_role can execute both');

-- ===== anon: a real call is refused ========================================================================================
set local role anon;
select throws_ok($$ select public.set_guard_slot('d0d0d0d0-0000-4000-8000-000000000001', 1, 'x', null, null) $$, '42501', null,
                 'anon calling set_guard_slot gets permission denied');
select throws_ok($$ select public.move_guard_slot('d0d0d0d0-0000-4000-8000-000000000001', 1, 2, null, null, null) $$, '42501', null,
                 'anon calling move_guard_slot gets permission denied');
reset role;

-- ===== set_guard_slot as the admin =========================================================================================
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"a0a0a0a0-0000-4000-8000-0000000000a1","role":"authenticated"}', true);

-- assign into an empty slot: padded name is trimmed, empty phone stored as NULL
select is(public.set_guard_slot('d0d0d0d0-0000-4000-8000-000000000001', 1, '  Alice  ', '', null), 'saved', 'assign into an empty slot: saved');
reset role;   -- phone columns are closed to SELECT for authenticated (F2): verify as the privileged connection
select results_eq($$ select guard_name, guard_phone, employee_id::text from public.branch_guard_slots
                      where detachment_id = 'd0d0d0d0-0000-4000-8000-000000000001' and slot_number = 1 $$,
                  $$ values ('Alice'::text, null::text, null::text) $$, 'the row holds the trimmed name and a NULL phone');
select is((select count(*)::int from public.guard_slot_history
            where detachment_id = 'd0d0d0d0-0000-4000-8000-000000000001' and slot_number = 1 and action = 'assign'
              and old_guard_name is null and old_employee_id is null and new_guard_name = 'Alice' and new_guard_phone is null
              and changed_by = 'a0a0a0a0-0000-4000-8000-0000000000a1'), 1,
          'one assign history row, changed_by = the caller');
set local role authenticated;

-- reassign (employee set): old_* come from the row it replaced
select is(public.set_guard_slot('d0d0d0d0-0000-4000-8000-000000000001', 1, 'Bob', '0917', 'e1e1e1e1-0000-4000-8000-000000000011'), 'saved',
          'reassign over an occupied slot: saved');
reset role;   -- phone columns are closed to SELECT for authenticated (F2): verify as the privileged connection
select is((select count(*)::int from public.guard_slot_history
            where detachment_id = 'd0d0d0d0-0000-4000-8000-000000000001' and slot_number = 1 and action = 'reassign'
              and old_guard_name = 'Alice' and new_guard_name = 'Bob' and new_guard_phone = '0917'
              and new_employee_id = 'e1e1e1e1-0000-4000-8000-000000000011'), 1, 'one reassign history row with the right old_* / new_*');
set local role authenticated;
select is((select count(*)::int from public.branch_guard_slots
            where detachment_id = 'd0d0d0d0-0000-4000-8000-000000000001' and slot_number = 1), 1, 'still exactly one row for the slot');

-- clear (blank / whitespace target values)
select is(public.set_guard_slot('d0d0d0d0-0000-4000-8000-000000000001', 1, '', '   ', null), 'cleared', 'blank target clears the slot');
select is((select count(*)::int from public.branch_guard_slots
            where detachment_id = 'd0d0d0d0-0000-4000-8000-000000000001' and slot_number = 1), 0, 'the row is gone');
reset role;   -- phone columns are closed to SELECT for authenticated (F2): verify as the privileged connection
select is((select count(*)::int from public.guard_slot_history
            where detachment_id = 'd0d0d0d0-0000-4000-8000-000000000001' and slot_number = 1 and action = 'remove'
              and old_guard_name = 'Bob' and old_guard_phone = '0917' and new_guard_name is null), 1, 'one remove history row');
set local role authenticated;

-- clearing an empty slot: no write, no history
select is(public.set_guard_slot('d0d0d0d0-0000-4000-8000-000000000001', 1, null, null, null), 'unchanged', 'clearing an empty slot: unchanged');
select is((select count(*)::int from public.guard_slot_history
            where detachment_id = 'd0d0d0d0-0000-4000-8000-000000000001' and slot_number = 1), 3, 'no history row for the no-op (assign, reassign, remove only)');

-- p_check_current: a match writes, a mismatch is stale and changes nothing
select is(public.set_guard_slot('d0d0d0d0-0000-4000-8000-000000000001', 2, '  Carl ', '  ', null), 'saved', 'seed slot 2 (trimmed, empty phone -> NULL)');
select is(public.set_guard_slot('d0d0d0d0-0000-4000-8000-000000000001', 2, 'Dan', null, null, true, null, 'Carl', null), 'saved',
          'expectation matches the current row: saved');
select is(public.set_guard_slot('d0d0d0d0-0000-4000-8000-000000000001', 2, 'Eve', null, null, true, null, 'Carl', null), 'stale',
          'expectation no longer matches: stale');
select is((select guard_name from public.branch_guard_slots where detachment_id = 'd0d0d0d0-0000-4000-8000-000000000001' and slot_number = 2),
          'Dan', 'a stale call left the row unchanged');
select is((select count(*)::int from public.guard_slot_history where detachment_id = 'd0d0d0d0-0000-4000-8000-000000000001' and slot_number = 2), 2,
          'a stale call wrote no history (assign + reassign only)');
select is(public.set_guard_slot('d0d0d0d0-0000-4000-8000-000000000001', 3, 'Fay', null, null, true, null, null, null), 'saved',
          'an all-NULL expectation matches an empty slot: saved');
select is(public.set_guard_slot('d0d0d0d0-0000-4000-8000-000000000001', 4, 'Gus', null, null, true, null, 'Zed', null), 'stale',
          'an expectation of a guard in an empty slot: stale');
select is((select count(*)::int from public.branch_guard_slots where detachment_id = 'd0d0d0d0-0000-4000-8000-000000000001' and slot_number = 4), 0,
          'the stale call created no row');
select is(public.set_guard_slot('d0d0d0d0-0000-4000-8000-000000000001', 2, null, null, null, true, null, 'Dan', null), 'cleared',
          'a clear with a matching expectation: cleared');
select is(public.set_guard_slot('d0d0d0d0-0000-4000-8000-000000000001', 3, null, null, null, true, null, 'Zed', null), 'stale',
          'a clear with a wrong expectation: stale, row kept');
select is((select count(*)::int from public.branch_guard_slots where detachment_id = 'd0d0d0d0-0000-4000-8000-000000000001' and slot_number = 3), 1,
          'the stale clear kept the row');

-- argument checks: 22023 before anything else
select throws_ok($$ select public.set_guard_slot(null, 1, 'x', null, null) $$, '22023', null, 'NULL detachment: 22023');
select throws_ok($$ select public.set_guard_slot('d0d0d0d0-0000-4000-8000-000000000001', null, 'x', null, null) $$, '22023', null, 'NULL slot: 22023');
select throws_ok($$ select public.set_guard_slot('d0d0d0d0-0000-4000-8000-000000000001', 0, 'x', null, null) $$, '22023', null, 'slot 0: 22023');

-- ===== move_guard_slot as the admin ========================================================================================
-- swap two occupied slots: the guards trade places, the displaced guard is returned, two swap history rows
select results_eq($$ select r->>'status', r->'displaced'->>'guard_name', r->'displaced'->>'guard_phone', r->'displaced'->>'employee_id'
                       from (select public.move_guard_slot('d0d0d0d0-0000-4000-8000-000000000001', 10, 11,
                                      'e1e1e1e1-0000-4000-8000-000000000011', 'Mia', '0911',
                                      true, 'e1e1e1e1-0000-4000-8000-000000000012', 'Noe', '0922') as r) q $$,
                  $$ values ('moved'::text, 'Noe'::text, '0922'::text, 'e1e1e1e1-0000-4000-8000-000000000012'::text) $$,
                  'swap two occupied slots: moved, displaced = the destination guard');
select results_eq($$ select slot_number, guard_name, employee_id::text from public.branch_guard_slots
                      where detachment_id = 'd0d0d0d0-0000-4000-8000-000000000001' and slot_number in (10, 11) order by slot_number $$,
                  $$ values (10, 'Noe'::text, 'e1e1e1e1-0000-4000-8000-000000000012'::text), (11, 'Mia'::text, 'e1e1e1e1-0000-4000-8000-000000000011'::text) $$,
                  'the two guards traded places');
select is((select count(*)::int from public.guard_slot_history where detachment_id = 'd0d0d0d0-0000-4000-8000-000000000001' and action = 'swap'
             and slot_number in (10, 11) and changed_by = 'a0a0a0a0-0000-4000-8000-0000000000a1'), 2, 'two swap history rows');
select is((select count(*)::int from public.guard_slot_history where detachment_id = 'd0d0d0d0-0000-4000-8000-000000000001' and action = 'swap'
             and slot_number = 11 and old_guard_name = 'Noe' and new_guard_name = 'Mia' and new_employee_id = 'e1e1e1e1-0000-4000-8000-000000000011'), 1,
          'the destination swap row: old = Noe, new = Mia');
select is((select count(*)::int from public.guard_slot_history where detachment_id = 'd0d0d0d0-0000-4000-8000-000000000001' and action = 'swap'
             and slot_number = 10 and old_guard_name = 'Mia' and new_guard_name = 'Noe' and new_employee_id = 'e1e1e1e1-0000-4000-8000-000000000012'), 1,
          'the source swap row: old = Mia, new = Noe');

-- move into an empty slot (destination expectation omitted): displaced is JSON null
select results_eq($$ select r->>'status', r->>'displaced', jsonb_typeof(r->'displaced')
                       from (select public.move_guard_slot('d0d0d0d0-0000-4000-8000-000000000001', 11, 13,
                                      'e1e1e1e1-0000-4000-8000-000000000011', 'Mia', '0911') as r) q $$,
                  $$ values ('moved'::text, null::text, 'null'::text) $$, 'move into an empty slot: moved, displaced null');
select results_eq($$ select slot_number, guard_name from public.branch_guard_slots
                      where detachment_id = 'd0d0d0d0-0000-4000-8000-000000000001' and slot_number in (11, 13) order by slot_number $$,
                  $$ values (13, 'Mia'::text) $$, 'slot 11 is empty, slot 13 holds Mia');
select is((select count(*)::int from public.guard_slot_history where detachment_id = 'd0d0d0d0-0000-4000-8000-000000000001' and action = 'swap'
             and slot_number in (11, 13)), 3, 'the move into empty wrote one swap row per slot (slot 13: 1; slot 11: 2 with the earlier swap)');

-- stale outcomes: nothing changes
select is(public.move_guard_slot('d0d0d0d0-0000-4000-8000-000000000001', 10, 13, 'e1e1e1e1-0000-4000-8000-000000000012', 'WRONG', '0922')->>'status',
          'stale', 'wrong expected source: stale');
select is(public.move_guard_slot('d0d0d0d0-0000-4000-8000-000000000001', 11, 10, null, null, null)->>'status',
          'stale', 'empty source (even with an all-NULL expectation): stale');
select is(public.move_guard_slot('d0d0d0d0-0000-4000-8000-000000000001', 10, 13, 'e1e1e1e1-0000-4000-8000-000000000012', 'Noe', '0922',
                                 true, null, null, null)->>'status',
          'stale', 'p_check_dst with a wrong (empty) destination expectation: stale');
select results_eq($$ select slot_number, guard_name from public.branch_guard_slots
                      where detachment_id = 'd0d0d0d0-0000-4000-8000-000000000001' and slot_number in (10, 11, 13) order by slot_number $$,
                  $$ values (10, 'Noe'::text), (13, 'Mia'::text) $$, 'the stale calls changed nothing');
select is((select count(*)::int from public.guard_slot_history where detachment_id = 'd0d0d0d0-0000-4000-8000-000000000001' and action = 'swap'
             and slot_number in (10, 11, 13)), 4, 'the stale calls wrote no history (slot 10: 1, slot 11: 2, slot 13: 1 swap rows from the earlier moves)');
select is(public.move_guard_slot('d0d0d0d0-0000-4000-8000-000000000001', 10, 11, 'e1e1e1e1-0000-4000-8000-000000000012', 'Noe', '0922',
                                 true, null, null, null)->>'status',
          'moved', 'p_check_dst with an all-NULL expectation matches an empty destination: moved');

-- same_slot: before any write
select is(public.move_guard_slot('d0d0d0d0-0000-4000-8000-000000000001', 13, 13, null, null, null)::text, '{"status": "same_slot"}',
          'same slot: same_slot, writes nothing');
select is((select guard_name from public.branch_guard_slots where detachment_id = 'd0d0d0d0-0000-4000-8000-000000000001' and slot_number = 13),
          'Mia', 'same_slot left the row alone');

-- argument checks
select throws_ok($$ select public.move_guard_slot(null, 1, 2, null, null, null) $$, '22023', null, 'move: NULL detachment: 22023');
select throws_ok($$ select public.move_guard_slot('d0d0d0d0-0000-4000-8000-000000000001', 0, 2, null, null, null) $$, '22023', null, 'move: from 0: 22023');
select throws_ok($$ select public.move_guard_slot('d0d0d0d0-0000-4000-8000-000000000001', 1, null, null, null, null) $$, '22023', null, 'move: NULL to: 22023');

-- legacy row: empty guard_name and a padded phone move when the expectation is passed VERBATIM (no trimming of expectations)
select is(public.move_guard_slot('d0d0d0d0-0000-4000-8000-000000000001', 12, 14, null, '', ' 0933 ')->>'status', 'moved',
          'a legacy row (empty name, padded phone) moves with its expectation verbatim');
reset role;   -- phone columns are closed to SELECT for authenticated (F2): verify as the privileged connection
select results_eq($$ select guard_name, guard_phone from public.branch_guard_slots
                      where detachment_id = 'd0d0d0d0-0000-4000-8000-000000000001' and slot_number = 14 $$,
                  $$ values (''::text, ' 0933 '::text) $$, 'the legacy values moved untouched');
set local role authenticated;
select is(public.move_guard_slot('d0d0d0d0-0000-4000-8000-000000000001', 14, 12, null, null, '0933')->>'status', 'stale',
          'a trimmed expectation does NOT match the legacy row: stale');

-- ===== authorization =======================================================================================================
-- SA in scope (direct supervisor of D1): clear, assign, move all allowed
select set_config('request.jwt.claims', '{"sub":"a0a0a0a0-0000-4000-8000-0000000000b1","role":"authenticated"}', true);
select is(public.set_guard_slot('d0d0d0d0-0000-4000-8000-000000000001', 20, null, null, null), 'cleared', 'SA in scope: clear allowed');
select is(public.set_guard_slot('d0d0d0d0-0000-4000-8000-000000000001', 21, 'Sue', '0021', null), 'saved', 'SA in scope: assign allowed');
select is(public.move_guard_slot('d0d0d0d0-0000-4000-8000-000000000001', 22, 23, null, 'S22', '0022')->>'status', 'moved', 'SA in scope: move allowed');
reset role;   -- the history read rule names the admin tier: count as the privileged connection
select is((select count(*)::int from public.guard_slot_history where detachment_id = 'd0d0d0d0-0000-4000-8000-000000000001'
             and changed_by = 'a0a0a0a0-0000-4000-8000-0000000000b1'), 4, 'SA in scope: history rows carry the SA as changed_by (1 remove + 1 assign + 2 swap)');
set local role authenticated;

-- linked-account SA (supervises D2, same client C1) writes D1
select set_config('request.jwt.claims', '{"sub":"a0a0a0a0-0000-4000-8000-0000000000c1","role":"authenticated"}', true);
select is(public.set_guard_slot('d0d0d0d0-0000-4000-8000-000000000001', 24, 'Lin', '0024', null), 'saved', 'linked-account SA: allowed');

-- SA OUT of scope (client C2): can SEE the occupied slots (read policy) but not change them (UPDATE/DELETE policy) -> 42501, never "unchanged"
select set_config('request.jwt.claims', '{"sub":"a0a0a0a0-0000-4000-8000-0000000000b1","role":"authenticated"}', true);
select throws_ok($$ select public.set_guard_slot('d0d0d0d0-0000-4000-8000-000000000003', 1, null, null, null) $$, '42501', null,
                 'out-of-scope SA clearing an occupied slot: 42501 (visible to read, refused for write)');
select throws_ok($$ select public.set_guard_slot('d0d0d0d0-0000-4000-8000-000000000003', 1, 'Hijack', '0', null) $$, '42501', null,
                 'out-of-scope SA overwriting an occupied slot: 42501');
select throws_ok($$ select public.move_guard_slot('d0d0d0d0-0000-4000-8000-000000000003', 1, 2, null, 'Occ3a', '0991') $$, '42501', null,
                 'out-of-scope SA moving between occupied slots: 42501');
select throws_ok($$ select public.move_guard_slot('d0d0d0d0-0000-4000-8000-000000000003', 1, 3, null, 'Occ3a', '0991') $$, '42501', null,
                 'out-of-scope SA moving into an empty slot: 42501');
select throws_ok($$ select public.set_guard_slot('d0d0d0d0-0000-4000-8000-000000000003', 5, 'Nope', '0', null) $$, '42501', null,
                 'out-of-scope SA assigning into an EMPTY slot: 42501 (insert policy)');

-- plain authenticated non-SA
select set_config('request.jwt.claims', '{"sub":"a0a0a0a0-0000-4000-8000-0000000000f1","role":"authenticated"}', true);
select throws_ok($$ select public.set_guard_slot('d0d0d0d0-0000-4000-8000-000000000001', 25, null, null, null) $$, '42501', null,
                 'plain authenticated user clearing an occupied slot: 42501');
select throws_ok($$ select public.move_guard_slot('d0d0d0d0-0000-4000-8000-000000000001', 25, 26, null, 'P25', '0025') $$, '42501', null,
                 'plain authenticated user moving an occupied slot: 42501');

-- inactive user (an inactive admin would otherwise see "empty" through the read policy): refused up front
select set_config('request.jwt.claims', '{"sub":"a0a0a0a0-0000-4000-8000-0000000000e1","role":"authenticated"}', true);
select throws_ok($$ select public.set_guard_slot('d0d0d0d0-0000-4000-8000-000000000001', 25, null, null, null) $$, '42501', null,
                 'inactive user clearing an occupied slot: 42501');
select throws_ok($$ select public.set_guard_slot('d0d0d0d0-0000-4000-8000-000000000001', 29, null, null, null) $$, '42501', null,
                 'inactive user clearing an EMPTY slot: 42501, not a false unchanged');
select throws_ok($$ select public.move_guard_slot('d0d0d0d0-0000-4000-8000-000000000001', 25, 26, null, 'P25', '0025') $$, '42501', null,
                 'inactive user moving: 42501');

-- nothing the denied callers tried changed anything
reset role;
select results_eq($$ select slot_number, guard_name from public.branch_guard_slots
                      where detachment_id = 'd0d0d0d0-0000-4000-8000-000000000003' order by slot_number $$,
                  $$ values (1, 'Occ3a'::text), (2, 'Occ3b'::text) $$, 'denied callers left the C2 slots unchanged (and created none)');
select results_eq($$ select slot_number, guard_name from public.branch_guard_slots
                      where detachment_id = 'd0d0d0d0-0000-4000-8000-000000000001' and slot_number in (25, 26, 29) order by slot_number $$,
                  $$ values (25, 'P25'::text) $$, 'denied callers left D1 slot 25 unchanged');
select is((select count(*)::int from public.guard_slot_history where detachment_id = 'd0d0d0d0-0000-4000-8000-000000000003'), 0,
          'denied callers wrote no history');

-- head SA (client C2): allowed on D3
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"a0a0a0a0-0000-4000-8000-0000000000d1","role":"authenticated"}', true);
select is(public.set_guard_slot('d0d0d0d0-0000-4000-8000-000000000003', 5, 'Head', '0005', null), 'saved', 'head SA: assign allowed');
select is(public.move_guard_slot('d0d0d0d0-0000-4000-8000-000000000003', 1, 3, null, 'Occ3a', '0991')->>'status', 'moved', 'head SA: move allowed');
select is(public.set_guard_slot('d0d0d0d0-0000-4000-8000-000000000003', 2, null, null, null), 'cleared', 'head SA: clear allowed');
reset role;

-- ===== service_role (BYPASSRLS, no auth.uid): not stopped by the active-user gate ===========================================
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select is(public.set_guard_slot('d0d0d0d0-0000-4000-8000-000000000001', 60, 'Svc', '0060', null), 'saved', 'service_role: allowed (changed_by NULL)');
select is(public.move_guard_slot('d0d0d0d0-0000-4000-8000-000000000001', 60, 61, null, 'Svc', '0060')->>'status', 'moved', 'service_role: move allowed');
reset role;
select is((select count(*)::int from public.guard_slot_history where detachment_id = 'd0d0d0d0-0000-4000-8000-000000000001' and slot_number in (60, 61)
             and changed_by is null), 3, 'service_role history rows carry a NULL changed_by');

-- ===== ROW_COUNT refusal: a restrictive DELETE policy hides rows from DELETE only (the FOR UPDATE read still sees them) ======
create policy pgtap_no_delete on public.branch_guard_slots as restrictive for delete to authenticated using (false);
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"a0a0a0a0-0000-4000-8000-0000000000a1","role":"authenticated"}', true);
select throws_ok($$ select public.set_guard_slot('d0d0d0d0-0000-4000-8000-000000000001', 40, null, null, null) $$, '42501', null,
                 'a clear whose DELETE removes 0 rows: 42501, not "cleared"');
select throws_ok($$ select public.move_guard_slot('d0d0d0d0-0000-4000-8000-000000000001', 41, 42, null, 'R41', '0041') $$, '42501', null,
                 'a move whose DELETE removes fewer rows than it locked: 42501');
reset role;
select results_eq($$ select slot_number, guard_name from public.branch_guard_slots
                      where detachment_id = 'd0d0d0d0-0000-4000-8000-000000000001' and slot_number in (40, 41, 42) order by slot_number $$,
                  $$ values (40, 'R40'::text), (41, 'R41'::text) $$, 'the refused clear and move changed nothing');
select is((select count(*)::int from public.guard_slot_history where detachment_id = 'd0d0d0d0-0000-4000-8000-000000000001' and slot_number in (40, 41, 42)), 0,
          'and wrote no history');
drop policy pgtap_no_delete on public.branch_guard_slots;

-- ===== atomicity: a failing history insert rolls the slot change back ======================================================
create function public.pgtap_refuse_history() returns trigger language plpgsql as $$ begin raise exception 'pgtap history refused' using errcode = 'P0001'; end $$;
create trigger pgtap_refuse_history before insert on public.guard_slot_history for each row execute function public.pgtap_refuse_history();
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"a0a0a0a0-0000-4000-8000-0000000000a1","role":"authenticated"}', true);
select throws_ok($$ select public.set_guard_slot('d0d0d0d0-0000-4000-8000-000000000001', 50, 'New50', '0050', null) $$, 'P0001', 'pgtap history refused',
                 'set_guard_slot (assign into empty): a failing history insert aborts the call');
select throws_ok($$ select public.set_guard_slot('d0d0d0d0-0000-4000-8000-000000000001', 51, 'Changed51', '0051', null) $$, 'P0001', 'pgtap history refused',
                 'set_guard_slot (reassign): a failing history insert aborts the call');
select throws_ok($$ select public.set_guard_slot('d0d0d0d0-0000-4000-8000-000000000001', 51, null, null, null) $$, 'P0001', 'pgtap history refused',
                 'set_guard_slot (clear): a failing history insert aborts the call');
select throws_ok($$ select public.move_guard_slot('d0d0d0d0-0000-4000-8000-000000000001', 52, 53, null, 'A52', '0052') $$, 'P0001', 'pgtap history refused',
                 'move_guard_slot: a failing history insert aborts the call');
reset role;
select results_eq($$ select slot_number, guard_name from public.branch_guard_slots
                      where detachment_id = 'd0d0d0d0-0000-4000-8000-000000000001' and slot_number between 50 and 53 order by slot_number $$,
                  $$ values (51, 'A51'::text), (52, 'A52'::text), (53, 'A53'::text) $$,
                  'every slot write rolled back with its history (no row for 50; 51, 52, 53 untouched)');
drop trigger pgtap_refuse_history on public.guard_slot_history;
drop function public.pgtap_refuse_history();

select * from finish();
rollback;
