-- Deployment Statistics KPI auto-fill PR 2 — "May re-apply?" flag on
-- dismissal movements.
--
-- The Departmental KPI sheet's Dismissed row splits May Re-apply vs
-- Blacklisted; the app captures that as a plain binary checkbox on the
-- dismissal movement (filing form + the detail page's post-file exit-details
-- editor — the same surfaces as exit_sub_reason and the resigned "Desirable?"
-- flag this mirrors, 20260818180000).
--
-- NULLABLE ON PURPOSE, NO DEFAULT: NULL means the movement predates the
-- checkbox. A DEFAULT would retro-label every pre-ship dismissal —
-- compute_deployment_stats only emits the may_reapply/blacklisted dims for
-- rows where the question was actually answered (may_reapply IS NOT NULL),
-- so the nullable column doubles as the reliable-from gate. The forms coerce
-- every post-ship save to true/false (unticked = blacklisted, owner ruling
-- 2026-08-24).

ALTER TABLE public.guard_movement_reports
  ADD COLUMN IF NOT EXISTS may_reapply boolean;

-- Type-gated like exit_sub_reason and desirable: only dismissals carry it.
ALTER TABLE public.guard_movement_reports
  DROP CONSTRAINT IF EXISTS guard_movement_reports_may_reapply_check;
ALTER TABLE public.guard_movement_reports
  ADD CONSTRAINT guard_movement_reports_may_reapply_check
  CHECK (may_reapply IS NULL OR movement_type = 'dismissed');

COMMENT ON COLUMN public.guard_movement_reports.may_reapply IS
  'Dismissals only: may this guard re-apply? NULL = filed before the checkbox existed (never backfilled); unticked saves write false (= blacklisted). Feeds the dismissed may_reapply/blacklisted dims in compute_deployment_stats().';
