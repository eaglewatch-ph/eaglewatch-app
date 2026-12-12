-- Backfill employees.detachment_id from each guard's most recent acknowledged
-- assignment_order. Needed because earlier versions of the guard-movement
-- actions only updated employees.status when an AO was acknowledged, leaving
-- employees.detachment_id NULL even after an admin issued the order. The
-- Employee Profile reads "Latest Detachment" from this column, so without
-- the backfill it shows blank.
-- Only touches rows where detachment_id IS NULL — any manually-set detachment
-- is preserved.
WITH latest_ao AS (
  SELECT DISTINCT ON (guard_id) guard_id, detachment_id
  FROM public.guard_movement_reports
  WHERE movement_type = 'assignment_order'
    AND review_status = 'acknowledged'
    AND detachment_id IS NOT NULL
  ORDER BY guard_id, effective_date DESC, created_at DESC
)
UPDATE public.employees e
SET detachment_id = l.detachment_id
FROM latest_ao l
WHERE l.guard_id = e.id
  AND e.detachment_id IS NULL;
