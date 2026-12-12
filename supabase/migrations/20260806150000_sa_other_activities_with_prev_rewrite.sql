-- Perf Tier 2 item 6 (2026-08-05 prod audit): sa_other_activities_with_prev
-- recomputed a 6-way UNION ALL per output row via a correlated subquery
-- (101k buffers / 234ms per call). Single-pass window rewrite; proven
-- equivalent on prod (EXCEPT ALL both directions = 0 over 946 rows).
-- Also clears the security_definer_view advisor ERROR (security_invoker)
-- and drops the accidental full anon grant.
CREATE OR REPLACE VIEW public.sa_other_activities_with_prev
WITH (security_invoker = true) AS
WITH all_subs AS (
  SELECT submitted_by, submitted_at AS filed_at FROM sa_soundoffs WHERE deleted_at IS NULL
  UNION ALL
  SELECT submitted_by, submitted_at FROM sa_inspections_sp WHERE deleted_at IS NULL
  UNION ALL
  SELECT submitted_by, submitted_at FROM sa_inspections_det WHERE deleted_at IS NULL
  UNION ALL
  SELECT submitted_by, created_at FROM sa_critical_incidents
  UNION ALL
  SELECT submitted_by, created_at FROM sa_accessibility_reports
  UNION ALL
  SELECT submitted_by, created_at FROM sa_other_activities
),
events AS (
  SELECT submitted_by, filed_at, NULL::uuid AS activity_id FROM all_subs
  UNION ALL
  SELECT submitted_by, created_at, id FROM sa_other_activities
),
scanned AS (
  -- Markers sort before same-timestamp events ((id IS NULL) false < true),
  -- so the frame "everything physically before me" contains exactly the
  -- events with filed_at strictly < the marker's created_at.
  SELECT activity_id,
         max(filed_at) FILTER (WHERE activity_id IS NULL) OVER (
           PARTITION BY submitted_by
           ORDER BY filed_at, (activity_id IS NULL)
           ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING
         ) AS previous_activity_at
  FROM events
)
SELECT o.id, o.sa_id, o.submitted_by, o.activity_date, o.category, o.time_in,
       o.time_out, o.detachment_id, o.description, o.findings, o.photo_url,
       o.created_at, o.latitude, o.longitude, o.travel_time_mins,
       o.time_spent_mins, o.actual_time_spent_mins, o.end_date,
       s.previous_activity_at
FROM sa_other_activities o
JOIN scanned s ON s.activity_id = o.id;

REVOKE ALL ON public.sa_other_activities_with_prev FROM anon;
