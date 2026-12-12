-- supabase/migrations/20260702140000_awol_batches_week_unique.sql
-- Finding 3: there was no uniqueness on awol_batches.week_of, so a check-then-
-- insert race in createOrGetBatch could create two batches for the same week.
-- Duplicate rows make getCurrentBatch's .maybeSingle() throw (multiple rows),
-- which the caller swallows → the Weekly Batch page renders a perpetual empty
-- state.
--
-- Enforce one non-cancelled batch per week. Cancelled batches are excluded so a
-- week can be cancelled and re-created. Verified: prod currently has zero
-- duplicate week_of rows, so this applies cleanly.

CREATE UNIQUE INDEX IF NOT EXISTS awol_batches_one_active_per_week
  ON public.awol_batches (week_of)
  WHERE status <> 'cancelled';
