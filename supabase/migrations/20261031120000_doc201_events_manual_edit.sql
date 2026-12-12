-- 201 history learns hand edits: a new event kind 'manual_edit', plus a unique key per import batch.
--
-- The Expiring Files history shows what changed on a 201 document and when. Until now only imports and approved
-- renewals wrote events, so a date fixed by hand on an employee's HR Documents tab never appeared there. The app now
-- writes one 'manual_edit' event (old date -> new date) whenever a hand edit really changes a 201 expiry date. Such an
-- event has no source: batch_id and submission_id are both NULL. Every other kind keeps today's rule (at least one
-- source). The CHECK on kind gains the new value.
--
-- The unique index (batch_id, employee_id, document_type_id) where batch_id is not null matches the key that
-- doc201_apply_import_writes already dedupes on with NOT EXISTS, so a replayed chunk can never leave two events for
-- one write; the index makes that a guarantee instead of a convention. Prod duplicate check 2026-10-30 = 0 groups.
-- idx_ede_batch stays (minimal change).
--
-- RELEASE: owner's explicit go needed before this reaches prod. First confirm no import commit is in flight (preview
-- batches with a live commit_started_at): the CHECK add (ACCESS EXCLUSIVE) and the index build (SHARE) queue behind
-- doc201_apply_import_writes. Then dry run in begin/rollback, apply via apply_migration (never db push), and verify the
-- two constraint definitions and the index. BEFORE the code merges: the writer inserts the new kind.
-- BACKOUT: revert only the writer (the reader tolerates the kind). Schema backout = drop the index, and restore the
-- old CHECKs only after the owner decides what happens to existing manual_edit rows, with writers stopped first.
--
-- No new table, function, grant or policy.

alter table public.employee_document_events
  drop constraint employee_document_events_kind_check,
  add constraint employee_document_events_kind_check
    check (kind in ('renewed', 'newly_expired', 'new_record', 'manual_edit'));

alter table public.employee_document_events
  drop constraint chk_ede_source,
  add constraint chk_ede_source
    check ((kind = 'manual_edit' and batch_id is null and submission_id is null)
        or (kind <> 'manual_edit' and (batch_id is not null or submission_id is not null)));

create unique index uq_ede_batch_employee_type
  on public.employee_document_events (batch_id, employee_id, document_type_id)
  where batch_id is not null;
