-- Manhour PR2 / I1: make reconcileDAR re-runs idempotent + non-destructive.
--
-- biometric_violations had only `id` as PK, so a re-run that delete-and-reinserted
-- (or blindly inserted) would clobber supervisor justifications + admin dispositions.
-- This adds a stable natural key for LIVE rows and an `auto_resolved` lifecycle state
-- so a discrepancy that disappears on re-run (DAR corrected) is marked obsolete, never deleted.

-- 1. Widen the status lifecycle: add 'auto_resolved' (a discrepancy no longer computed).
ALTER TABLE public.biometric_violations
  DROP CONSTRAINT IF EXISTS biometric_violations_status_check;
ALTER TABLE public.biometric_violations
  ADD CONSTRAINT biometric_violations_status_check
  CHECK (status IN ('pending','acknowledged','exempt','escalated','resolved','auto_resolved'));

-- 2. Natural key for LIVE rows only (obsolete rows excluded so a re-flagged
--    discrepancy can re-insert a fresh live row without colliding with history).
CREATE UNIQUE INDEX IF NOT EXISTS biometric_violations_natural_key_live
  ON public.biometric_violations (detachment_id, guard_id, work_date, shift, violation_type)
  WHERE status <> 'auto_resolved';

-- 3. Track the last Crosscheck run per batch (drives the I4 "stale - re-run recommended" hint).
ALTER TABLE public.biometric_import_batches
  ADD COLUMN IF NOT EXISTS dar_reconciled_at timestamptz;

COMMENT ON INDEX public.biometric_violations_natural_key_live IS
  'I1: idempotent reconcileDAR merge target. Unique per live (non-auto_resolved) discrepancy.';
