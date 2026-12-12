-- Proof for the index and unique key added by supabase/migrations/20261030150000_guard_slot_replay_parity.sql (replay
-- parity with live, 2026-10-30). Run by `supabase test db`; everything rolls back, synthetic fixtures only (fixed UUIDs).
--
-- Why it matters: the app upserts guard slots with onConflict 'detachment_id,slot_number' (slot-actions.ts), which Postgres
-- refuses (42P10) on a replayed database without the unique key; idx_gsh_det_time serves the per-detachment history list.
begin;
create extension if not exists pgtap with schema extensions;
select plan(9);

insert into public.clients (id, name) values
  ('d4d4d4d4-0000-4000-8000-0000000000c1', 'pgTAP Guard Slot Parity Client');
insert into public.detachments (id, name, area, city, client_id, start_date) values
  ('d4d4d4d4-0000-4000-8000-000000000001', 'pgTAP Guard Slot Parity D1', 'NCR', 'Pgtap City', 'd4d4d4d4-0000-4000-8000-0000000000c1', '2025-01-01');

-- 1-2. The index exists with live's name and definition.
select has_index('public', 'guard_slot_history', 'idx_gsh_det_time', array['detachment_id', 'changed_at'],
                 '#1 guard_slot_history has idx_gsh_det_time on (detachment_id, changed_at)');
select is((select pg_get_indexdef('public.idx_gsh_det_time'::regclass)),
          'CREATE INDEX idx_gsh_det_time ON public.guard_slot_history USING btree (detachment_id, changed_at DESC)',
          '#2 idx_gsh_det_time is btree (detachment_id, changed_at DESC), like live');

-- 3-5. Exactly one unique key on exactly the two columns, under live's name, not deferrable, validated.
create function pg_temp.key_count() returns int language sql as $$
  select count(*)::int from pg_constraint c
   where c.contype in ('u', 'p') and c.conrelid = 'public.branch_guard_slots'::regclass
     and array_length(c.conkey, 1) = 2
     and c.conkey @> array[(select attnum from pg_attribute where attrelid = c.conrelid and attname = 'detachment_id'),
                           (select attnum from pg_attribute where attrelid = c.conrelid and attname = 'slot_number')]
$$;
select is(pg_temp.key_count(), 1, '#3 exactly one unique key on (detachment_id, slot_number)');
select is((select contype::text || '/' || condeferrable::text || '/' || convalidated::text
             from pg_constraint where conrelid = 'public.branch_guard_slots'::regclass
              and conname = 'branch_guard_slots_detachment_id_slot_number_key'),
          'u/false/true', '#4 the key has live''s name, is UNIQUE, not deferrable, validated');
select col_is_unique('public', 'branch_guard_slots', array['detachment_id', 'slot_number'],
                     '#5 col_is_unique(detachment_id, slot_number)');

-- 6-8. It behaves: the app's upsert works (insert, then update), a plain duplicate is refused.
insert into public.branch_guard_slots (detachment_id, slot_number, guard_name)
  values ('d4d4d4d4-0000-4000-8000-000000000001', 1, 'pgTAP Guard One')
  on conflict (detachment_id, slot_number) do update set guard_name = excluded.guard_name;
insert into public.branch_guard_slots (detachment_id, slot_number, guard_name)
  values ('d4d4d4d4-0000-4000-8000-000000000001', 1, 'pgTAP Guard Two')
  on conflict (detachment_id, slot_number) do update set guard_name = excluded.guard_name;
select is((select count(*)::int from public.branch_guard_slots where detachment_id = 'd4d4d4d4-0000-4000-8000-000000000001'), 1,
          '#6 the upsert on (detachment_id, slot_number) leaves one row');
select is((select guard_name from public.branch_guard_slots where detachment_id = 'd4d4d4d4-0000-4000-8000-000000000001' and slot_number = 1),
          'pgTAP Guard Two', '#7 ... and the second upsert updated it');
select throws_ok($$ insert into public.branch_guard_slots (detachment_id, slot_number)
                    values ('d4d4d4d4-0000-4000-8000-000000000001', 1) $$,
                 '23505', null, '#8 a plain duplicate (detachment_id, slot_number) violates the key');

-- 9. The index is the one a per-detachment, newest-first history read can use (planner-independent: the catalog says so).
select is((select i.indisvalid and i.indisready from pg_index i where i.indexrelid = 'public.idx_gsh_det_time'::regclass),
          true, '#9 idx_gsh_det_time is valid and ready');

select * from finish();
rollback;
