-- PR 3, Task 19: dar_dashboard_metrics RPC.
--
-- Per-detachment compliance summary over [p_date_from, p_date_to]. Returns:
--   - days_with_mismatch: count of eligible days that had an escalation but
--     no submitted DAR (v1 approximation; structural pool×IDOF comparison
--     remains the responsibility of list-dar-rows.ts inline Mismatch logic).
--   - on_time_submissions: count of eligible days with a submitted DAR
--     whose is_late = false (signed on or before the deadline).
--   - total_eligible_days: count of dates where the detachment was enrolled
--     AND operational on that day. Excludes pre-enrollment days from the
--     denominator (per spec §11.2).
--   - completion_pct: submitted ÷ eligible × 100 (rounded to 1 decimal).
--     Includes drafts via the on_time_submissions filter for now; the
--     dashboard column distinguishes 100% submitted vs 100% draft via the
--     entries.draft_or_submitted check, not via this aggregate.

CREATE OR REPLACE FUNCTION dar_dashboard_metrics(
  p_date_from date,
  p_date_to date,
  p_det_ids uuid[]
) RETURNS TABLE (
  detachment_id uuid,
  days_with_mismatch int,
  on_time_submissions int,
  total_eligible_days int,
  completion_pct numeric
) LANGUAGE plpgsql STABLE AS $$
BEGIN
  RETURN QUERY
  WITH date_series AS (
    SELECT generate_series(p_date_from, p_date_to, interval '1 day')::date AS work_date
  ),
  eligible AS (
    SELECT
      d.id AS detachment_id,
      ds.work_date
    FROM detachments d
    CROSS JOIN date_series ds
    WHERE d.id = ANY(p_det_ids)
      AND d.is_dar_enabled = true
      AND (d.dar_enabled_at IS NULL OR ds.work_date >= d.dar_enabled_at::date)
      AND d.status IN ('operational', 'single_post')
  ),
  per_day AS (
    SELECT
      e.detachment_id,
      e.work_date,
      EXISTS (
        SELECT 1 FROM dar_entries de
        WHERE de.detachment_id = e.detachment_id
          AND de.work_date = e.work_date
          AND de.draft_or_submitted IN ('submitted','amended')
      ) AS submitted,
      EXISTS (
        SELECT 1 FROM dar_entries de
        WHERE de.detachment_id = e.detachment_id
          AND de.work_date = e.work_date
          AND de.draft_or_submitted IN ('submitted','amended')
          AND de.is_late = false
      ) AS on_time,
      EXISTS (
        SELECT 1 FROM dar_escalations esc
        WHERE esc.detachment_id = e.detachment_id
          AND esc.work_date = e.work_date
      ) AS escalated
    FROM eligible e
  )
  SELECT
    p.detachment_id,
    COUNT(*) FILTER (WHERE p.escalated AND NOT p.submitted)::int  AS days_with_mismatch,
    COUNT(*) FILTER (WHERE p.on_time)::int                         AS on_time_submissions,
    COUNT(*)::int                                                  AS total_eligible_days,
    CASE WHEN COUNT(*) = 0 THEN 0::numeric
      ELSE ROUND((COUNT(*) FILTER (WHERE p.submitted))::numeric / COUNT(*) * 100, 1)
    END AS completion_pct
  FROM per_day p
  GROUP BY p.detachment_id;
END;
$$;

GRANT EXECUTE ON FUNCTION dar_dashboard_metrics(date, date, uuid[]) TO authenticated;
