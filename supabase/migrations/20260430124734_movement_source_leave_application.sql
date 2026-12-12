-- ================================================================
-- Schema groundwork for the future leave_applications →
-- guard_movement_reports backfill. Adds a nullable FK column on
-- guard_movement_reports that will track which leave_applications row
-- a given movement was migrated from. Unique partial index guarantees
-- one-to-one mapping, so the backfill SQL can be re-run safely
-- (`INSERT ... WHERE NOT EXISTS (... source_leave_application_id = la.id)`).
--
-- The actual backfill is intentionally deferred — ops triggers it when
-- the migration of historical SL/EL leaves is ready. This migration
-- only lays the rails.
-- ================================================================

ALTER TABLE public.guard_movement_reports
  ADD COLUMN IF NOT EXISTS source_leave_application_id uuid
    REFERENCES public.leave_applications(id) ON DELETE SET NULL;

CREATE UNIQUE INDEX IF NOT EXISTS uq_guard_movement_source_leave_app
  ON public.guard_movement_reports(source_leave_application_id)
  WHERE source_leave_application_id IS NOT NULL;
