-- 20260726180000_experience_milestone_awards_guard_self_read.sql
-- Guard portal "Years of Service" card (guard-facing Experience surface):
-- a guard needs to see their OWN awarded service milestones so they can be
-- shown a small "N Years of Service" badge once HR has actually issued it.
--
-- experience_milestone_awards' existing SELECT policy
-- (20260724150000_experience_milestone_awards.sql) is admin/supervisor/
-- accounting-only — a guard-authenticated client gets zero rows back even
-- when the query is filtered to their own employee_id, because RLS checks
-- the caller's role, not the row. Add a second, narrowly-scoped SELECT
-- policy (RLS policies are OR'd together, so the admin/supervisor/
-- accounting policy above is untouched):
--   - only rows for the caller's OWN employee record, matched via
--     user_id OR linked_user_ids[] (multi-login alias — mirrors
--     aliasMatchOr in lib/auth-link.ts / the inline pattern used by
--     dar_rls_supervisor_scope.sql etc.)
--   - only status = 'awarded' — a guard must never see a 'prepared' (not
--     yet handed over) or bare-pending milestone; the spec is explicit
--     that only an actually-issued award may be acknowledged to the guard.
-- This does not widen access to any other guard's row, nor to prepared/
-- skipped rows on the guard's own record.

CREATE POLICY experience_milestone_awards_guard_self_read ON public.experience_milestone_awards
  FOR SELECT TO authenticated
  USING (
    (SELECT public.is_active_user())
    AND status = 'awarded'
    AND EXISTS (
      SELECT 1 FROM public.employees e
      WHERE e.id = experience_milestone_awards.employee_id
        AND (e.user_id = (SELECT auth.uid()) OR (SELECT auth.uid()) = ANY (e.linked_user_ids))
    )
  );
