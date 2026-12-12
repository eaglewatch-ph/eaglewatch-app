-- Proof for the four foreign keys added by supabase/migrations/20261029120000_bootstrap_detachment_fks.sql (plan
-- docs/superpowers/plans/2026-10-29-replay-parity-batch.md, T1). Run by `supabase test db`; everything rolls back,
-- synthetic fixtures only (.invalid addresses, fixed UUIDs).
--
-- Why it matters: PostgREST builds embeds from foreign keys, so without temp_out_guards -> detachments the Stores master
-- list's `temp_out_guards ... detachments(name)` fails PGRST200 on a replayed database. The other three FKs bring the
-- replay in line with live too. Names and ON DELETE actions are the ones live has (Step 0, 2026-10-29).
begin;
create extension if not exists pgtap with schema extensions;
select plan(14);

-- Helpers: FKs found by SHAPE (conrelid, confrelid, conkey, confkey), the way the migration finds them.
create function pg_temp.fk_count(p_tbl regclass, p_col text, p_ref regclass, p_refcol text) returns int
language sql as $$
  select count(*)::int from pg_constraint c
   where c.contype = 'f' and c.conrelid = p_tbl and c.confrelid = p_ref
     and c.conkey  = array[(select attnum from pg_attribute where attrelid = p_tbl and attname = p_col)]
     and c.confkey = array[(select attnum from pg_attribute where attrelid = p_ref and attname = p_refcol)]
$$;
create function pg_temp.fk_info(p_tbl regclass, p_col text, p_ref regclass, p_refcol text) returns text
language sql as $$
  select c.conname || '/' || c.confdeltype::text || '/' || c.convalidated::text from pg_constraint c
   where c.contype = 'f' and c.conrelid = p_tbl and c.confrelid = p_ref
     and c.conkey  = array[(select attnum from pg_attribute where attrelid = p_tbl and attname = p_col)]
     and c.confkey = array[(select attnum from pg_attribute where attrelid = p_ref and attname = p_refcol)]
$$;

-- ---- fixtures, created as the privileged connection --------------------------------------------------------------------
insert into auth.users (id, email, aud, role) values
  ('d3d3d3d3-0000-4000-8000-0000000000a1', 'pgtap-bootstrap-fk@pgtap.invalid', 'authenticated', 'authenticated');
insert into public.clients (id, name) values
  ('d3d3d3d3-0000-4000-8000-0000000000c1', 'pgTAP Bootstrap FK Client');
insert into public.detachments (id, name, area, city, client_id, start_date) values
  ('d3d3d3d3-0000-4000-8000-000000000001', 'pgTAP Bootstrap FK D1', 'NCR', 'Pgtap City', 'd3d3d3d3-0000-4000-8000-0000000000c1', '2025-01-01'),
  ('d3d3d3d3-0000-4000-8000-000000000002', 'pgTAP Bootstrap FK D2', 'NCR', 'Pgtap City', 'd3d3d3d3-0000-4000-8000-0000000000c1', '2025-01-01');
insert into public.branch_guard_slots (id, detachment_id, slot_number) values
  ('d3d3d3d3-0000-4000-8000-000000000101', 'd3d3d3d3-0000-4000-8000-000000000001', 1),
  ('d3d3d3d3-0000-4000-8000-000000000102', 'd3d3d3d3-0000-4000-8000-000000000002', 1);
insert into public.guard_slot_history (id, detachment_id, slot_number, action, changed_by) values
  ('d3d3d3d3-0000-4000-8000-000000000201', 'd3d3d3d3-0000-4000-8000-000000000001', 1, 'assign', 'd3d3d3d3-0000-4000-8000-0000000000a1'),
  ('d3d3d3d3-0000-4000-8000-000000000202', 'd3d3d3d3-0000-4000-8000-000000000002', 1, 'assign', null);
insert into public.temp_out_guards (id, detachment_id, guard_name) values
  ('d3d3d3d3-0000-4000-8000-000000000301', 'd3d3d3d3-0000-4000-8000-000000000001', 'pgTAP Temp Out One'),
  ('d3d3d3d3-0000-4000-8000-000000000302', 'd3d3d3d3-0000-4000-8000-000000000002', 'pgTAP Temp Out Two'),
  ('d3d3d3d3-0000-4000-8000-000000000303', null, 'pgTAP Temp Out Unassigned');

-- 1-4. Exactly ONE single-column FK of each shape (a second under another name would make an embed ambiguous, PGRST201).
select is(pg_temp.fk_count('public.branch_guard_slots', 'detachment_id', 'public.detachments', 'id'), 1,
          '#1 exactly one FK branch_guard_slots(detachment_id) -> detachments(id)');
select is(pg_temp.fk_count('public.guard_slot_history', 'detachment_id', 'public.detachments', 'id'), 1,
          '#2 exactly one FK guard_slot_history(detachment_id) -> detachments(id)');
select is(pg_temp.fk_count('public.guard_slot_history', 'changed_by', 'auth.users', 'id'), 1,
          '#3 exactly one FK guard_slot_history(changed_by) -> auth.users(id)');
select is(pg_temp.fk_count('public.temp_out_guards', 'detachment_id', 'public.detachments', 'id'), 1,
          '#4 exactly one FK temp_out_guards(detachment_id) -> detachments(id)');

-- 5-8. Live's name and ON DELETE action, validated.
select is(pg_temp.fk_info('public.branch_guard_slots', 'detachment_id', 'public.detachments', 'id'),
          'branch_guard_slots_detachment_id_fkey/c/true', '#5 branch_guard_slots FK is ON DELETE CASCADE, validated, live name');
select is(pg_temp.fk_info('public.guard_slot_history', 'detachment_id', 'public.detachments', 'id'),
          'guard_slot_history_detachment_id_fkey/c/true', '#6 guard_slot_history detachment FK is ON DELETE CASCADE, validated, live name');
select is(pg_temp.fk_info('public.guard_slot_history', 'changed_by', 'auth.users', 'id'),
          'guard_slot_history_changed_by_fkey/n/true', '#7 guard_slot_history changed_by FK is ON DELETE SET NULL, validated, live name');
select is(pg_temp.fk_info('public.temp_out_guards', 'detachment_id', 'public.detachments', 'id'),
          'temp_out_guards_detachment_id_fkey/n/true', '#8 temp_out_guards FK is ON DELETE SET NULL, validated, live name');

-- 9. A slot for a detachment that does not exist is refused (positive control: the fixture inserts above were accepted).
select throws_ok($$ insert into public.branch_guard_slots (detachment_id, slot_number)
                    values ('d3d3d3d3-0000-4000-8000-0000000000ff', 9) $$,
                 '23503', null, '#9 a guard slot for an unknown detachment violates the FK');

-- 10-14. Deleting rows behaves as live does.
delete from public.detachments where id = 'd3d3d3d3-0000-4000-8000-000000000002';
select is((select count(*)::int from public.branch_guard_slots where detachment_id = 'd3d3d3d3-0000-4000-8000-000000000002'), 0,
          '#10 deleting a detachment cascades to its guard slots');
select is((select count(*)::int from public.guard_slot_history where detachment_id = 'd3d3d3d3-0000-4000-8000-000000000002'), 0,
          '#11 deleting a detachment cascades to its slot history');
select results_eq($$ select detachment_id is null from public.temp_out_guards where id = 'd3d3d3d3-0000-4000-8000-000000000302' $$,
                  $$ values (true) $$, '#12 deleting a detachment keeps its temp-out row and sets detachment_id NULL');
select is((select count(*)::int from public.branch_guard_slots where detachment_id = 'd3d3d3d3-0000-4000-8000-000000000001')
          + (select count(*)::int from public.guard_slot_history where detachment_id = 'd3d3d3d3-0000-4000-8000-000000000001')
          + (select count(*)::int from public.temp_out_guards where detachment_id = 'd3d3d3d3-0000-4000-8000-000000000001'),
          3, '#13 another detachment''s rows are untouched');

delete from auth.users where id = 'd3d3d3d3-0000-4000-8000-0000000000a1';
select results_eq($$ select changed_by is null from public.guard_slot_history where id = 'd3d3d3d3-0000-4000-8000-000000000201' $$,
                  $$ values (true) $$, '#14 deleting an auth user keeps the history row and sets changed_by NULL');

select * from finish();
rollback;
