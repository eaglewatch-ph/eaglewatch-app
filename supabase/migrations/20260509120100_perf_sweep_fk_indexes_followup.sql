-- Perf sweep phase 1 — followup
--
-- The previous migration (20260509120000) dropped 8 unused indexes flagged
-- by the advisor. Five of those were composite indexes that happened to
-- prefix-cover an FK column (e.g., `idx_holidays_client_id` was a partial
-- index on client_id, `idx_leave_applications_guard_dates` led with
-- guard_id). Dropping them turned 5 previously-covered FKs into
-- unindexed FKs.
--
-- Add the simple single-column index for each so the FK constraint check
-- and any direct .eq() filter hit an index.

CREATE INDEX IF NOT EXISTS idx_holidays_client_id ON public.holidays (client_id);
CREATE INDEX IF NOT EXISTS idx_leave_3rd_day_status_guard_id ON public.leave_3rd_day_status (guard_id);
CREATE INDEX IF NOT EXISTS idx_leave_3rd_day_status_parent_movement_id ON public.leave_3rd_day_status (parent_movement_id);
CREATE INDEX IF NOT EXISTS idx_leave_applications_guard_id ON public.leave_applications (guard_id);
CREATE INDEX IF NOT EXISTS idx_non_conforming_tag_audits_tag_id ON public.non_conforming_tag_audits (tag_id);
