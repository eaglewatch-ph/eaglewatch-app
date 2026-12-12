-- Defense-in-depth (follow-up to RLS status-gating PR #160): gate the
-- employees directory read behind is_active_user(). Previously qual=true, so
-- an offboarded account with a still-valid JWT (~1h token life) could read the
-- full employee directory via PostgREST. This was the ONE table left ungated
-- in Phase 2 because onboarding (/profile-setup) read employees as the pending
-- user; that read has now moved behind link_profile_via_guard_code() (definer,
-- see 20260604_150500), so no non-active user needs employees SELECT.
--
-- Active admins/SAs/supervisors/guards are unaffected (was true -> still true
-- for them). anon already had no SELECT policy on employees. The /accessibility
-- form read is reached only by status='active' users (middleware routes pending
-- users to /profile-setup or /pending), so it is unaffected.
--
-- Reversible: ALTER POLICY "employees: authenticated read" ON public.employees USING (true).
alter policy "employees: authenticated read"
  on public.employees
  using ((select public.is_active_user()));
