-- supabase/migrations/20260518100500_guard_requests_write_policies.sql
--
-- The Phase 1 migrations created the Guard Requests tables with SELECT-only
-- RLS policies. Server-action writes use the SSR client (not service_role)
-- per the repo convention (see lib/movements/submit.ts), so we need explicit
-- INSERT/UPDATE/DELETE policies for authenticated users. App-level guards
-- (requireSupervisorOrAdmin / requireAdmin) enforce who can write what;
-- these policies just unblock the RLS layer.

-- guard_requests: writes by any authenticated user (app gates the rest)
CREATE POLICY "authenticated_insert" ON public.guard_requests
  FOR INSERT TO authenticated
  WITH CHECK ((SELECT auth.role()) = 'authenticated');
CREATE POLICY "authenticated_update" ON public.guard_requests
  FOR UPDATE TO authenticated
  USING ((SELECT auth.role()) = 'authenticated')
  WITH CHECK ((SELECT auth.role()) = 'authenticated');
CREATE POLICY "authenticated_delete" ON public.guard_requests
  FOR DELETE TO authenticated
  USING ((SELECT auth.role()) = 'authenticated');

-- guard_request_audit: insert-only (append-only log)
CREATE POLICY "authenticated_insert" ON public.guard_request_audit
  FOR INSERT TO authenticated
  WITH CHECK ((SELECT auth.role()) = 'authenticated');

-- guard_request_coguard_votes: insert (seeded on submit) + update (vote casting)
CREATE POLICY "authenticated_insert" ON public.guard_request_coguard_votes
  FOR INSERT TO authenticated
  WITH CHECK ((SELECT auth.role()) = 'authenticated');
CREATE POLICY "authenticated_update" ON public.guard_request_coguard_votes
  FOR UPDATE TO authenticated
  USING ((SELECT auth.role()) = 'authenticated')
  WITH CHECK ((SELECT auth.role()) = 'authenticated');

-- notifications: insert (fan-out from server actions). own_read + own_update
-- policies from the 100300 migration already cover the recipient's reads + mark-as-read.
CREATE POLICY "authenticated_insert" ON public.notifications
  FOR INSERT TO authenticated
  WITH CHECK ((SELECT auth.role()) = 'authenticated');
