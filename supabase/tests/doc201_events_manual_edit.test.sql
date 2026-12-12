-- Proof for migration 20261031120000_doc201_events_manual_edit.sql.
-- Run by `supabase test db`; everything rolls back, synthetic fixtures only (.invalid address, fixed UUIDs).
--
-- Under test: employee_document_events accepts kind 'manual_edit' only with no source (batch_id and submission_id both NULL),
-- every other kind still needs a source, unknown kinds are rejected, and (batch_id, employee_id, document_type_id) is unique
-- where batch_id is not null (manual rows have no batch, so any number of them may share an employee and type).
begin;
create extension if not exists pgtap with schema extensions;
select plan(20);

-- ---- fixtures, created as the privileged connection ------------------------------------------------------------------
insert into public.clients (id, name) values ('d0c20300-0000-4000-8000-0000000000d1', 'pgTAP EME Client');
insert into public.detachments (id, name, area, city, client_id, start_date) values
  ('d0c20300-0000-4000-8000-000000000001', 'pgTAP EME D1', 'NCR', 'Pgtap City', 'd0c20300-0000-4000-8000-0000000000d1', '2025-01-01');
insert into public.document_types (id, key, label) values
  ('d0c20300-0000-4000-8000-00000000a001', 'pgtap_eme_a', 'pgTAP EME A'),
  ('d0c20300-0000-4000-8000-00000000a002', 'pgtap_eme_b', 'pgTAP EME B');
insert into public.employees (id, employee_type, status, detachment_id, first_name, last_name) values
  ('d0c20300-0000-4000-8000-000000000e01', 'guard', 'on_duty', 'd0c20300-0000-4000-8000-000000000001', 'pgtap', 'eme-1'),
  ('d0c20300-0000-4000-8000-000000000e02', 'guard', 'on_duty', 'd0c20300-0000-4000-8000-000000000001', 'pgtap', 'eme-2');
insert into public.doc201_import_batches (id, status) values
  ('d0c20300-0000-4000-8000-00000000b001', 'committed'),
  ('d0c20300-0000-4000-8000-00000000b002', 'committed');
-- A real submission is not needed: the CHECK only looks at NULL-ness, but the column has a foreign key, so submission-bearing
-- inserts below use an id that does not exist ONLY where the CHECK must fire first (23514 is raised before the FK is checked).

-- ---- manual_edit: accepted with no source, rejected with one ---------------------------------------------------------
select lives_ok($$ insert into public.employee_document_events (batch_id, submission_id, employee_id, document_type_id, kind, old_expiry, new_expiry)
  values (null, null, 'd0c20300-0000-4000-8000-000000000e01', 'd0c20300-0000-4000-8000-00000000a001', 'manual_edit', '2026-01-01', '2026-02-02') $$,
  '1. manual_edit with batch_id and submission_id both NULL is accepted');
select throws_ok($$ insert into public.employee_document_events (batch_id, submission_id, employee_id, document_type_id, kind)
  values ('d0c20300-0000-4000-8000-00000000b001', null, 'd0c20300-0000-4000-8000-000000000e01', 'd0c20300-0000-4000-8000-00000000a002', 'manual_edit') $$,
  '23514', null, '2. manual_edit with a batch_id is rejected');
select throws_ok($$ insert into public.employee_document_events (batch_id, submission_id, employee_id, document_type_id, kind)
  values (null, 'd0c20300-0000-4000-8000-00000000c001', 'd0c20300-0000-4000-8000-000000000e01', 'd0c20300-0000-4000-8000-00000000a002', 'manual_edit') $$,
  '23514', null, '3. manual_edit with a submission_id is rejected');

-- ---- the other kinds still need a source -----------------------------------------------------------------------------
select throws_ok(format($$ insert into public.employee_document_events (batch_id, submission_id, employee_id, document_type_id, kind)
  values (null, null, 'd0c20300-0000-4000-8000-000000000e01', 'd0c20300-0000-4000-8000-00000000a002', %L) $$, k),
  '23514', null, '4. ' || k || ' with no source is still rejected')
from unnest(array['renewed', 'newly_expired', 'new_record']) k;
select throws_ok($$ insert into public.employee_document_events (batch_id, employee_id, document_type_id, kind)
  values ('d0c20300-0000-4000-8000-00000000b001', 'd0c20300-0000-4000-8000-000000000e01', 'd0c20300-0000-4000-8000-00000000a002', 'bogus') $$,
  '23514', null, '5. an unknown kind is rejected');

-- ---- the batch key is unique ------------------------------------------------------------------------------------------
select lives_ok($$ insert into public.employee_document_events (batch_id, employee_id, document_type_id, kind)
  values ('d0c20300-0000-4000-8000-00000000b001', 'd0c20300-0000-4000-8000-000000000e02', 'd0c20300-0000-4000-8000-00000000a001', 'renewed') $$,
  '6. a first event for (batch, employee, type) is accepted');
select throws_ok($$ insert into public.employee_document_events (batch_id, employee_id, document_type_id, kind)
  values ('d0c20300-0000-4000-8000-00000000b001', 'd0c20300-0000-4000-8000-000000000e02', 'd0c20300-0000-4000-8000-00000000a001', 'renewed') $$,
  '23505', null, '7. the same (batch, employee, type) again is rejected');
select throws_ok($$ insert into public.employee_document_events (batch_id, employee_id, document_type_id, kind)
  values ('d0c20300-0000-4000-8000-00000000b001', 'd0c20300-0000-4000-8000-000000000e02', 'd0c20300-0000-4000-8000-00000000a001', 'new_record') $$,
  '23505', null, '8. ...even with a different kind');
select lives_ok($$ insert into public.employee_document_events (batch_id, employee_id, document_type_id, kind)
  values ('d0c20300-0000-4000-8000-00000000b002', 'd0c20300-0000-4000-8000-000000000e02', 'd0c20300-0000-4000-8000-00000000a001', 'renewed'),
         ('d0c20300-0000-4000-8000-00000000b001', 'd0c20300-0000-4000-8000-000000000e01', 'd0c20300-0000-4000-8000-00000000a001', 'renewed'),
         ('d0c20300-0000-4000-8000-00000000b001', 'd0c20300-0000-4000-8000-000000000e02', 'd0c20300-0000-4000-8000-00000000a002', 'renewed') $$,
  '9. a different batch, employee or type is not a duplicate');
select lives_ok($$ insert into public.employee_document_events (batch_id, submission_id, employee_id, document_type_id, kind, old_expiry, new_expiry)
  values (null, null, 'd0c20300-0000-4000-8000-000000000e01', 'd0c20300-0000-4000-8000-00000000a001', 'manual_edit', '2026-02-02', '2026-03-03') $$,
  '10. a second manual_edit for the same employee and type (batch NULL) is accepted');
select is((select count(*) from public.employee_document_events
            where employee_id = 'd0c20300-0000-4000-8000-000000000e01' and document_type_id = 'd0c20300-0000-4000-8000-00000000a001'
              and batch_id is null), 2::bigint, '11. ...and both manual rows exist');

-- ---- definitions -------------------------------------------------------------------------------------------------------
select ok(exists (select 1 from pg_indexes where schemaname = 'public' and indexname = 'uq_ede_batch_employee_type'), '12. the unique index exists');
select ok((select i.indisunique from pg_index i where i.indexrelid = 'public.uq_ede_batch_employee_type'::regclass), '13. ...and is unique');
select ok((select i.indpred is not null from pg_index i where i.indexrelid = 'public.uq_ede_batch_employee_type'::regclass), '14. ...and is partial');
select ok((select pg_get_indexdef('public.uq_ede_batch_employee_type'::regclass) like '%(batch_id, employee_id, document_type_id)%WHERE (batch_id IS NOT NULL)%'),
          '15. ...on (batch_id, employee_id, document_type_id) where batch_id is not null');
select ok((select pg_get_constraintdef(oid) like '%manual_edit%' from pg_constraint
            where conrelid = 'public.employee_document_events'::regclass and conname = 'employee_document_events_kind_check'),
          '16. the kind CHECK lists manual_edit');
select ok((select pg_get_constraintdef(oid) like '%manual_edit%batch_id IS NULL%submission_id IS NULL%' from pg_constraint
            where conrelid = 'public.employee_document_events'::regclass and conname = 'chk_ede_source'),
          '17. chk_ede_source ties manual_edit to no source');
select ok(exists (select 1 from pg_indexes where schemaname = 'public' and indexname = 'idx_ede_batch'), '18. idx_ede_batch is kept');

select * from finish();
rollback;
