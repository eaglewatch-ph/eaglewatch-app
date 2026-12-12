-- supabase/migrations/20260520150000_overdue_movements_view_tightening.sql
--
-- Follow-up tightening recommended in the PR #22 review:
--   1. Drop the implicit `GRANT ALL` on v_overdue_movements + v_employee_effective_status
--      down to just `GRANT SELECT`. INSERT/UPDATE/DELETE were never used through
--      the views — writes go to the underlying tables directly. Principle of
--      least privilege.
--   2. Add `security_invoker = true` to v_overdue_movements so its `NOT EXISTS`
--      subquery respects the caller's RLS on guard_movement_reports (matches
--      v_employee_effective_status which is already security_invoker).
--
-- Neither change affects today's read path — tracker/page.tsx + the
-- v_employee_effective_status consumer only SELECT, and authenticated users
-- are already the only role with access to either view's underlying tables.

REVOKE ALL ON public.v_overdue_movements FROM authenticated;
REVOKE ALL ON public.v_employee_effective_status FROM authenticated;

GRANT SELECT ON public.v_overdue_movements TO authenticated;
GRANT SELECT ON public.v_employee_effective_status TO authenticated;

ALTER VIEW public.v_overdue_movements SET (security_invoker = true);
