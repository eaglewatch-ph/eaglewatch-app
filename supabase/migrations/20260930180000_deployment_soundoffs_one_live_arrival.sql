-- One live arrival per assignment order.
--
-- deployment_soundoffs had no per-AO uniqueness: client_submission_id only
-- dedups replays of the SAME submission, so two separate submissions (a guard
-- on a stale page, or a guard and a supervisor relaying at the same moment)
-- could both record an arrival for one AO. Readers take the earliest live row,
-- so the second was invisible in the admin list (only the earliest is
-- voidable) and would silently become the effective arrival if the first were
-- voided.
--
-- Partial on voided_at IS NULL so voiding a mistaken arrival frees the AO for a
-- fresh one. Prod on 2026-09-30: 42 live arrivals over 42 AOs, 0 duplicates, so
-- this builds cleanly; the table is tiny, so no CONCURRENTLY. The app turns the
-- 23505 this raises into an "already recorded" answer
-- (lib/deployment-soundoff/record.ts), and checks before inserting too.
CREATE UNIQUE INDEX IF NOT EXISTS deployment_soundoffs_one_live_per_movement
  ON deployment_soundoffs (movement_id) WHERE voided_at IS NULL;
