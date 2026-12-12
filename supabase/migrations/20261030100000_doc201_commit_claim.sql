-- Commit lease for the 201 importer.
-- A commit stages its plan (commit_plan) BEFORE any write and clears it only at
-- the final status flip, so "plan set, status still preview" cannot tell a commit
-- that is running right now from one that died halfway. A second admin opening
-- the import page used to see a live "Finish import" button for a save still in
-- progress, and two concurrent replays could double the batch's events.
-- commitDoc201Import now claims the batch with one guarded UPDATE that stamps
-- this column; a claim older than the lease (10 minutes, app-side) counts as
-- abandoned and can be re-claimed. No grant or policy change: the table's
-- existing table-level grants already cover a new column.
ALTER TABLE public.doc201_import_batches
  ADD COLUMN IF NOT EXISTS commit_started_at timestamptz;

COMMENT ON COLUMN public.doc201_import_batches.commit_started_at IS
  'Commit lease: stamped when a commit attempt claims the batch (status = preview); cleared again if the attempt returns an error. A claim older than the lease counts as abandoned. Kept after the final flip as history.';
