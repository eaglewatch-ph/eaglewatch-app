-- 20260817150000_training_enrollment_sync.sql
-- Durable throttle marker for the background enrollment sync (see
-- app/dashboard/enrollment-sync-actions.ts). The client component also
-- throttles via localStorage, but that is per-browser and clearable — this
-- column is what actually bounds how often the targeting resolver runs.
--
-- No GRANT block: `employees` is a pre-existing table whose grants are already
-- in place, and the 2026-10-30 auto-expose change only affects NEW tables.
ALTER TABLE employees
  ADD COLUMN IF NOT EXISTS training_enrollment_synced_at timestamptz;

COMMENT ON COLUMN employees.training_enrollment_synced_at IS
  'Last time curriculum targeting was resolved for this employee and missing training_enrollments rows were upserted. Written by syncMyEnrollments; read only as a throttle.';
