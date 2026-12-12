-- supabase/migrations/20260528_010000_dar_entries_carry_over.sql
-- Carry-over from yesterday: column for the verify badge + unique constraint
-- to prevent concurrent carry-over duplicate inserts (race condition fix).

ALTER TABLE public.dar_entries
  ADD COLUMN IF NOT EXISTS carried_from_yesterday boolean NOT NULL DEFAULT false;

COMMENT ON COLUMN public.dar_entries.carried_from_yesterday IS
  'Pre-filled by carry-over action. UI shows a verify badge.';

-- Unique constraint preventing two concurrent carry-over inserts from
-- duplicating rows. Also protects any future write path from double-insert.
CREATE UNIQUE INDEX IF NOT EXISTS uq_dar_entries_det_date_post_shift
  ON public.dar_entries (detachment_id, work_date, post_id, shift);
