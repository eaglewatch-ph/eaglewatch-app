-- Harden ddo_regen_requests (PR B review follow-up):
-- 1. Enforce "one OPEN request per detachment" at the DB level (the app does a
--    read-before-write dedup, but a unique partial index closes the TOCTOU race).
--    Replaces the plain partial index from 20260626120000 (same predicate, now UNIQUE).
-- 2. Constrain `status` to the two valid values.
DROP INDEX IF EXISTS ddo_regen_requests_open_idx;

CREATE UNIQUE INDEX IF NOT EXISTS ddo_regen_requests_one_open_per_det
  ON ddo_regen_requests (detachment_id) WHERE status = 'open';

ALTER TABLE ddo_regen_requests
  ADD CONSTRAINT ddo_regen_requests_status_chk CHECK (status IN ('open', 'resolved'));
