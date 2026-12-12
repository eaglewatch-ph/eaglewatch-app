-- Roster Remarks audit timestamp.
-- The supervisor-portal roster lets a supervisor edit a free-text `remarks`
-- note per guard (employees.remarks). We add a companion timestamp so the
-- roster can surface "last edited" on the Remarks cell. Additive + nullable;
-- existing rows stay NULL until the note is next edited. No GRANT needed —
-- ALTER on an existing table inherits the table's grants.
ALTER TABLE public.employees
  ADD COLUMN IF NOT EXISTS remarks_updated_at timestamptz;

COMMENT ON COLUMN public.employees.remarks_updated_at IS
  'When employees.remarks was last edited (set by setGuardRemarks in the supervisor roster). NULL = never edited since this column was added.';
