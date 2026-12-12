-- 20260603_020000_ias_void_columns.sql
-- Soft-void + edit-attribution columns for IAS correction.
-- "Voided" ⇔ voided_at IS NOT NULL. No status enum — consistent with the
-- timestamp-based workflow state already on ias_records.
ALTER TABLE public.ias_records
  ADD COLUMN IF NOT EXISTS voided_at   timestamptz,
  ADD COLUMN IF NOT EXISTS voided_by   uuid REFERENCES auth.users(id),
  ADD COLUMN IF NOT EXISTS void_reason text,
  ADD COLUMN IF NOT EXISTS updated_by  uuid REFERENCES auth.users(id);

COMMENT ON COLUMN public.ias_records.voided_at IS
  'When set, this IAS is voided (soft-cancelled). Excluded from active counts; still shown (badged) for the trail.';
