-- ================================================================
-- Drop NOT NULL on supervisor_id across the three report tables.
--
-- Step 1 (β shape) of dropping the redundant supervisor_id column.
-- 3/5 admins lack an employees row matched on user_id alone, so the
-- pre-Path-A .limit(1) fallback wrote the wrong supervisor's id. The
-- display layer already prefers submitted_by + a userIdToName lookup
-- (see app/dashboard/admin/deployment/guard-movement/page.tsx), so
-- supervisor_id is duplicate-of-submitted_by data with worse semantics.
--
-- This migration relaxes NOT NULL + drops the FK indexes only — the
-- column and FK stay so historical rows keep their (often-wrong)
-- attribution and rollback is trivial. A follow-up migration drops
-- the column entirely once writers no longer write it.
-- ================================================================

ALTER TABLE public.guard_movement_reports
  ALTER COLUMN supervisor_id DROP NOT NULL;

ALTER TABLE public.guard_mounting_reports
  ALTER COLUMN supervisor_id DROP NOT NULL;

ALTER TABLE public.augmentation_reports
  ALTER COLUMN supervisor_id DROP NOT NULL;

DROP INDEX IF EXISTS public.idx_guard_movement_reports_supervisor_id;
DROP INDEX IF EXISTS public.idx_guard_mounting_reports_supervisor_id;
DROP INDEX IF EXISTS public.idx_augmentation_reports_supervisor_id;
