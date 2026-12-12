-- ================================================================
-- v_employee_effective_status — single source of truth for "is this
-- employee currently AWOL Unverified or whatever their stored status
-- says?" Wraps the existing v_overdue_movements view so every consumer
-- (queries, RLS, exports, dashboards) reads the same derivation
-- expression instead of inventing its own join.
--
-- security_invoker = true so RLS on employees and guard_movement_reports
-- still applies — staff portal callers see what they're allowed to see.
-- ================================================================

CREATE OR REPLACE VIEW public.v_employee_effective_status
WITH (security_invoker = true)
AS
SELECT
  e.id                                  AS employee_id,
  e.full_name,
  e.status                              AS stored_status,
  CASE
    -- AWOL Unverified takes precedence over stored status when an
    -- acknowledged leave-type movement is past expected_return with no
    -- subsequent return-to-duty acknowledgement (the v_overdue_movements
    -- view already encapsulates that condition).
    WHEN EXISTS (SELECT 1 FROM public.v_overdue_movements o WHERE o.guard_id = e.id)
      THEN 'awol_unverified'
    ELSE e.status
  END                                   AS effective_status,
  -- Surface the controlling overdue movement so callers can deep-link
  -- back to the originating movement record without re-running the join.
  (
    SELECT o.id FROM public.v_overdue_movements o
    WHERE o.guard_id = e.id
    ORDER BY o.expected_return ASC
    LIMIT 1
  )                                     AS overdue_movement_id
FROM public.employees e;
