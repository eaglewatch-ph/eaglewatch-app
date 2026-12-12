-- 20260520_030700_notifications_dar_shortfall_unique.sql
-- Final review I2: dedupe supervisor shortfall notifications per (recipient, work_date).
--
-- Without this, every Type B submit/amend (e.g. an admin re-submitting the same
-- DAR multiple times in a day) creates a fresh row for every supervisor on the
-- detachment. The submitDAR insert catches unique_violation in its existing
-- try/catch fire-and-forget block so duplicates are silently dropped.
--
-- Partial WHERE keeps the constraint scoped — other notification kinds remain
-- unconstrained.

CREATE UNIQUE INDEX IF NOT EXISTS notifications_dar_shortfall_dedupe_idx
  ON public.notifications (recipient_id, (payload->>'work_date'))
  WHERE kind = 'dar.idof_shortfall';
