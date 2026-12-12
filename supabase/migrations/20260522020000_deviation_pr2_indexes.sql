-- PR 2 hot-query indexes for the Manpower Deviation shell migration.
--
-- Targets the four highest-frequency new query shapes added by ?type=all,
-- ?type=undertime, ?type=unmanned, and the unmanned materialize step:
--
--   1. Per-stream pending count scoped by detachment:
--        ... WHERE review_status = 'pending' AND detachment_id IN (...)
--   2. Oldest pending per stream scoped by detachment:
--        ... WHERE review_status = 'pending' AND detachment_id IN (...)
--        ORDER BY work_date ASC LIMIT 1
--   3. Cross-stream urgent fetch (Top-5 per stream by work_date ASC).
--   4. Activity feed: audit_log WHERE action IN (...) ORDER BY created_at DESC.
--
-- For 1-3 a single composite (detachment_id, review_status, work_date) covers
-- all three. Leading on detachment_id matches the role-scoping shape (SAs are
-- always restricted to a small detachment set; admin-level IN lists are wider
-- but the planner can still use the partial prefix).
--
-- For 4 a composite (action, created_at DESC) avoids the existing
-- idx_audit_log_action_prefix (varchar_pattern_ops — only useful for LIKE
-- 'deviation.%' patterns, not IN-filters) and the single-column created_at
-- index that doesn't help with the WHERE-side filter.
--
-- Existing single-column indexes are kept for backward compatibility with
-- queries that filter on detachment_id alone (legacy stacked view + other
-- pages); these composites layer on top.
--
-- Not using CREATE INDEX CONCURRENTLY because apply_migration runs in a
-- transaction. Tables are small enough (<5k rows each) that the brief lock
-- is acceptable.

CREATE INDEX IF NOT EXISTS idx_duty_ext_det_status_date
  ON public.duty_extensions (detachment_id, review_status, work_date);

CREATE INDEX IF NOT EXISTS idx_undertime_det_status_date
  ON public.undertime_reports (detachment_id, review_status, work_date);

CREATE INDEX IF NOT EXISTS idx_unmanned_post_reviews_det_status_date
  ON public.unmanned_post_reviews (detachment_id, review_status, work_date);

CREATE INDEX IF NOT EXISTS idx_audit_log_action_created
  ON public.audit_log (action, created_at DESC);

COMMENT ON INDEX public.idx_duty_ext_det_status_date IS
  'Covers PR 2 deviation dashboard queries: pending count + oldest pending + cross-stream urgent, scoped by detachment.';
COMMENT ON INDEX public.idx_undertime_det_status_date IS
  'Same role as idx_duty_ext_det_status_date but for undertime_reports.';
COMMENT ON INDEX public.idx_unmanned_post_reviews_det_status_date IS
  'Same role as idx_duty_ext_det_status_date but for unmanned_post_reviews — also serves the materialize step (period range select scoped by detachment).';
COMMENT ON INDEX public.idx_audit_log_action_created IS
  'Covers PR 2 dashboard activity-feed query: WHERE action IN (...) ORDER BY created_at DESC LIMIT 30. The existing idx_audit_log_action_prefix uses varchar_pattern_ops which only helps LIKE-prefix scans, not IN-filters.';
