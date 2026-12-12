-- 20260520_030200_dar_entries_post_name_snapshot.sql
-- Snapshot the post_name onto dar_entries at submit time so that renaming
-- a post in the pool does not retroactively change historical DAR rows.
-- NULL on draft rows (drafts render from the live pool); populated on
-- first transition to 'submitted' or 'amended' inside submitDAR.

ALTER TABLE public.dar_entries
  ADD COLUMN post_name_at_submit text;
