-- supabase/migrations/20260518100800_guard_requests_scoped_rls.sql
--
-- Replace the permissive `authenticated_read` SELECT policies on the
-- Guard Requests tables with scoped policies. App-layer scoping in
-- `getRequestsForSupervisor` is not enough — a determined supervisor
-- could craft a direct PostgREST query and read other detachments'
-- requests. RLS now enforces the same boundary at the DB.
--
-- Visibility matrix:
--   * Admin (profiles.roles @> '{admin}')      → every row
--   * Filing supervisor (auth.uid())           → rows they filed
--   * Detachment supervisor                    → rows in detachments
--                                                they're assigned to via
--                                                detachment_supervisors
--                                                (joined through employees
--                                                because detachment_supervisors
--                                                stores employee_id, not user_id)
--   * Subject guard                            → their own request rows
--                                                (employees.user_id OR
--                                                employees.linked_user_ids)
--   * Co-guard                                 → their own vote row (so
--                                                they can act on it) even
--                                                if they can't see the
--                                                parent request
--
-- Audit + co-guard-vote tables piggyback off the parent request's
-- visibility (with the co-guard self-vote escape hatch above).
--
-- All auth.uid() / role checks are wrapped in (SELECT ...) for initplan
-- hoisting per Supabase RLS perf guidance (see project memory entry
-- "Perf sweep — DONE 2026-05-09" and the existing
-- 20260518100400_cron_materialize_requests migration's style).

DROP POLICY IF EXISTS "authenticated_read" ON public.guard_requests;
DROP POLICY IF EXISTS "authenticated_read" ON public.guard_request_audit;
DROP POLICY IF EXISTS "authenticated_read" ON public.guard_request_coguard_votes;

CREATE POLICY "scoped_read" ON public.guard_requests
  FOR SELECT TO authenticated USING (
    -- Admin: full read
    EXISTS (
      SELECT 1 FROM public.profiles p
      WHERE p.id = (SELECT auth.uid())
        AND p.roles @> ARRAY['admin']::text[]
    )
    -- Filing supervisor: own filings
    OR filing_supervisor_id = (SELECT auth.uid())
    -- Detachment supervisor: assigned to this request's detachment
    -- (detachment_supervisors keys on employee_id, so hop through
    -- employees by user_id / linked_user_ids).
    OR EXISTS (
      SELECT 1
      FROM public.detachment_supervisors ds
      JOIN public.employees e ON e.id = ds.employee_id
      WHERE ds.detachment_id = guard_requests.detachment_id
        AND (
          e.user_id = (SELECT auth.uid())
          OR e.linked_user_ids @> ARRAY[(SELECT auth.uid())]::uuid[]
        )
    )
    -- Subject guard: their own request rows
    OR EXISTS (
      SELECT 1 FROM public.employees e
      WHERE e.id = guard_requests.subject_guard_id
        AND (
          e.user_id = (SELECT auth.uid())
          OR e.linked_user_ids @> ARRAY[(SELECT auth.uid())]::uuid[]
        )
    )
  );

-- Audit rows: follow the parent request's visibility. The nested SELECT
-- naturally re-enters guard_requests RLS, so we don't have to duplicate
-- the predicate.
CREATE POLICY "scoped_read" ON public.guard_request_audit
  FOR SELECT TO authenticated USING (
    EXISTS (
      SELECT 1 FROM public.guard_requests r
      WHERE r.id = guard_request_audit.request_id
    )
  );

-- Co-guard votes: follow parent request visibility, OR the co-guard
-- themselves can see (and act on) their own vote row.
CREATE POLICY "scoped_read" ON public.guard_request_coguard_votes
  FOR SELECT TO authenticated USING (
    EXISTS (
      SELECT 1 FROM public.guard_requests r
      WHERE r.id = guard_request_coguard_votes.request_id
    )
    OR EXISTS (
      SELECT 1 FROM public.employees e
      WHERE e.id = guard_request_coguard_votes.coguard_id
        AND (
          e.user_id = (SELECT auth.uid())
          OR e.linked_user_ids @> ARRAY[(SELECT auth.uid())]::uuid[]
        )
    )
  );

COMMENT ON POLICY "scoped_read" ON public.guard_requests IS
  'Admins see all; supervisors see their detachments + own filings; subject guards see their own. Replaces the previous open authenticated_read policy.';
