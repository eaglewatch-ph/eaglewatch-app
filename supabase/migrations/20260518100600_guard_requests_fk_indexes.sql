-- Phase 7 perf sweep — Task 29. Address get_advisors "unindexed foreign
-- keys" findings on tables introduced by the Guard Requests feature.
--
-- Skipped findings (intentionally):
--   - "unused index" advisories on idx_guard_requests_supervisor,
--     idx_coguard_votes_request, idx_coguard_votes_coguard — feature just
--     launched; these will be exercised once supervisors start filing.
--
-- Notes:
--   - Several other FK columns on guard_requests are already covered
--     (subject_guard_id, detachment_id, status+start_date, filing_supervisor_id).

CREATE INDEX IF NOT EXISTS idx_guard_request_audit_actor
  ON public.guard_request_audit (actor_id);

CREATE INDEX IF NOT EXISTS idx_guard_requests_admin_assigned_det
  ON public.guard_requests (admin_assigned_detachment_id);

CREATE INDEX IF NOT EXISTS idx_guard_requests_approved_by
  ON public.guard_requests (approved_by);

CREATE INDEX IF NOT EXISTS idx_guard_requests_cancelled_by
  ON public.guard_requests (cancelled_by);

CREATE INDEX IF NOT EXISTS idx_guard_requests_flagged_by
  ON public.guard_requests (flagged_by);

CREATE INDEX IF NOT EXISTS idx_guard_requests_materialized_movement
  ON public.guard_requests (materialized_movement_id);

CREATE INDEX IF NOT EXISTS idx_notifications_related_request
  ON public.notifications (related_request_id);
