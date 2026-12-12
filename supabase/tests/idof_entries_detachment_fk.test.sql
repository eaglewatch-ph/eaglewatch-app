-- Proof for the idof_entries -> detachments foreign key (supabase/migrations/20261028120000_idof_entries_detachment_fk.sql,
-- plan docs/superpowers/plans/2026-10-28-idof-detachment-fk.md). Run by `supabase test db`; everything rolls back, synthetic
-- fixtures only (.invalid addresses, fixed UUIDs).
--
-- Why it matters: PostgREST builds embeds from foreign keys, so without the FK the select
-- `idof_entries ... detachments!detachment_id!inner(client_id)` (lib/unmanned/load-gaps.ts) fails PGRST200 on a replayed database.
-- Mirrors live: ON DELETE CASCADE, so a detachment delete takes its IDOF lines with it; the app's delete guard still refuses a
-- detachment that has IDOF lines because detachment_dependents() counts every FK, cascading or not (row 5).
begin;
create extension if not exists pgtap with schema extensions;
select plan(7);

-- ---- fixtures, created as the privileged connection --------------------------------------------------------------------
insert into public.clients (id, name) values
  ('b2b2b2b2-0000-4000-8000-0000000000c1', 'pgTAP IDOF FK Client');
insert into public.detachments (id, name, area, city, client_id, start_date) values
  ('b2b2b2b2-0000-4000-8000-000000000001', 'pgTAP IDOF FK D1', 'NCR', 'Pgtap City', 'b2b2b2b2-0000-4000-8000-0000000000c1', '2025-01-01'),
  ('b2b2b2b2-0000-4000-8000-000000000002', 'pgTAP IDOF FK D2', 'NCR', 'Pgtap City', 'b2b2b2b2-0000-4000-8000-0000000000c1', '2025-01-01');
insert into public.idof_entries (id, detachment_id, request_type, shift, post_type, start_date) values
  ('b2b2b2b2-0000-4000-8000-000000000101', 'b2b2b2b2-0000-4000-8000-000000000001', 'new', 'day', 'permanent', '2025-01-01'),
  ('b2b2b2b2-0000-4000-8000-000000000102', 'b2b2b2b2-0000-4000-8000-000000000002', 'new', 'day', 'permanent', '2025-01-01');

-- 1. Exactly ONE single-column FK idof_entries(detachment_id) -> detachments(id), found by shape (a second under another name would
--    make PostgREST's `!detachment_id` hint ambiguous, PGRST201).
select is((select count(*)::int
              from pg_constraint c
             where c.contype = 'f'
               and c.conrelid  = 'public.idof_entries'::regclass
               and c.confrelid = 'public.detachments'::regclass
               and c.conkey  = array[(select attnum from pg_attribute where attrelid = 'public.idof_entries'::regclass and attname = 'detachment_id')]
               and c.confkey = array[(select attnum from pg_attribute where attrelid = 'public.detachments'::regclass and attname = 'id')]),
          1, '#1 exactly one FK idof_entries(detachment_id) -> detachments(id)');

-- 2. It is validated and ON DELETE CASCADE, like live.
select is((select confdeltype::text || '/' || convalidated::text from pg_constraint
            where conrelid = 'public.idof_entries'::regclass and contype = 'f' and confrelid = 'public.detachments'::regclass),
          'c/true', '#2 the FK is ON DELETE CASCADE and validated');

-- 3. An IDOF line for a detachment that does not exist is refused.
select throws_ok($$ insert into public.idof_entries (detachment_id, request_type, shift)
                    values ('b2b2b2b2-0000-4000-8000-0000000000ff', 'new', 'day') $$,
                 '23503', null, '#3 an IDOF line for an unknown detachment violates the FK');

-- 4. A valid line is accepted (positive control for row 3).
select lives_ok($$ insert into public.idof_entries (detachment_id, request_type, shift)
                   values ('b2b2b2b2-0000-4000-8000-000000000001', 'new', 'day') $$,
                '#4 an IDOF line for an existing detachment is accepted');

-- 5. The delete preflight sees the FK (detachment_dependents is granted to service_role only; the preflight runs on the admin client).
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select results_eq($$ select row_count::int from public.detachment_dependents('b2b2b2b2-0000-4000-8000-000000000002')
                      where referencing_table = 'idof_entries' $$,
                  $$ values (1) $$, '#5 detachment_dependents(D2) reports its IDOF line through the FK');
reset role;
select set_config('request.jwt.claims', '', true);

-- 6-7. Deleting a detachment removes its own IDOF line(s) and only those.
delete from public.detachments where id = 'b2b2b2b2-0000-4000-8000-000000000002';
select is((select count(*)::int from public.idof_entries where detachment_id = 'b2b2b2b2-0000-4000-8000-000000000002'), 0,
          '#6 deleting a detachment cascades to its IDOF line');
select is((select count(*)::int from public.idof_entries where detachment_id = 'b2b2b2b2-0000-4000-8000-000000000001'), 2,
          '#7 another detachment''s IDOF lines are untouched');

select * from finish();
rollback;
