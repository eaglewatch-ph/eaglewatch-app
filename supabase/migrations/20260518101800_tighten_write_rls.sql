-- supabase/migrations/20260518101800_tighten_write_rls.sql
--
-- Item 15: the original write policies on guard_requests were
-- USING ((SELECT auth.role()) = 'authenticated') — open to every
-- logged-in user. App-level guards (requireSupervisorOrAdmin,
-- requireAdmin) do the real authorization, but the RLS layer should
-- be defense in depth.
--
-- Scoped tightening:
--   * UPDATE  — admin OR the filing supervisor of the row
--   * DELETE  — admin only (the app never deletes; this exists so a
--               service-role escape hatch is the only path, with
--               admin role as a safety net for direct PostgREST)
--   * INSERT  — left at "authenticated" since the only entry point is
--               the supervisor submit action which sets
--               filing_supervisor_id from auth.uid() server-side.
--               Tightening WITH CHECK to filing_supervisor_id =
--               auth.uid() is safe and removes the "file as someone
--               else" attack surface.
--
-- guard_request_audit / guard_request_coguard_votes / notifications
-- insert policies stay as authenticated — those rows are always
-- written through server actions or the SQL cron (service_role
-- bypasses RLS), and the predicates needed to express "fan-out is
-- legitimate" are too complex to encode in RLS without locking out
-- legitimate writes.
--
-- Following the project's RLS-perf convention: (SELECT auth.uid())
-- wrapper for initplan hoisting (see memory "Perf sweep — DONE
-- 2026-05-09").

-- ---------------------------------------------------------------------------
-- guard_requests
-- ---------------------------------------------------------------------------

-- INSERT: only file as yourself. The submit action sets
-- filing_supervisor_id from auth.uid() already; this enforces the
-- same at the DB. Admins don't file (they review), so no admin
-- bypass needed; if one ever does, the service-role client is the
-- escape hatch.
DROP POLICY IF EXISTS "authenticated_insert" ON public.guard_requests;
CREATE POLICY "scoped_insert" ON public.guard_requests
  FOR INSERT TO authenticated
  WITH CHECK (filing_supervisor_id = (SELECT auth.uid()));

-- UPDATE: admin OR filing supervisor. Both USING and WITH CHECK so a
-- malicious UPDATE that ALSO rewrites filing_supervisor_id to "their"
-- id is still rejected post-write.
DROP POLICY IF EXISTS "authenticated_update" ON public.guard_requests;
CREATE POLICY "scoped_update" ON public.guard_requests
  FOR UPDATE TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.profiles
      WHERE id = (SELECT auth.uid())
        AND roles @> ARRAY['admin']::text[]
    )
    OR filing_supervisor_id = (SELECT auth.uid())
  )
  WITH CHECK (
    EXISTS (
      SELECT 1 FROM public.profiles
      WHERE id = (SELECT auth.uid())
        AND roles @> ARRAY['admin']::text[]
    )
    OR filing_supervisor_id = (SELECT auth.uid())
  );

-- DELETE: admin only. The application code never deletes guard_requests
-- (cancellation is a status transition, not a row delete), so this is
-- effectively "deny" for the normal flow. Service-role still bypasses.
DROP POLICY IF EXISTS "authenticated_delete" ON public.guard_requests;
CREATE POLICY "admin_delete" ON public.guard_requests
  FOR DELETE TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.profiles
      WHERE id = (SELECT auth.uid())
        AND roles @> ARRAY['admin']::text[]
    )
  );

COMMENT ON POLICY "scoped_insert" ON public.guard_requests IS
  'Defense in depth: enforce filing_supervisor_id = auth.uid() at the RLS layer so a malicious PostgREST POST cannot file as another supervisor. App layer also sets this.';
COMMENT ON POLICY "scoped_update" ON public.guard_requests IS
  'Admin or the filing supervisor of the row. WITH CHECK mirrors USING so an UPDATE rewriting filing_supervisor_id to escape ownership is still rejected.';
COMMENT ON POLICY "admin_delete" ON public.guard_requests IS
  'Admin only — the app never deletes guard_requests (cancellation is a status transition).';

-- guard_request_audit / guard_request_coguard_votes / notifications
-- INSERT policies are intentionally left at "authenticated_insert" =
-- (SELECT auth.role()) = 'authenticated'. They are write-side fan-out
-- from server actions where the recipient set is computed server-side;
-- expressing "this fan-out is legitimate" in RLS is impractical and
-- the app-level matrix is the source of truth.
