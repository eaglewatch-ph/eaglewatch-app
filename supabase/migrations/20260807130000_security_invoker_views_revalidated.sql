-- Advisor lint 0010 (security_definer_view): re-fix the 4 remaining ERRORs.
--
-- All four views were hardened once before (20260601130000 advisor sweep /
-- 20260603140003 for v_user_last_activity: security_invoker = true + anon
-- revoke), but the June soft-delete work re-created them with plain
-- CREATE OR REPLACE VIEW — which RESETS unlisted reloptions — and two of the
-- migrations even re-granted anon:
--   * 20260622130001_uir_ci_soft_delete.sql
--       → v_uir_shortfall_daily, v_uir_deviations
--   * 20260623120001_sa_soundoffs_inspections_soft_delete.sql
--       → v_inspection_deviations, v_user_last_activity (GRANT ... TO anon)
--   * 20260623170000_sa_inspections_det_ps_soft_delete.sql
--       → v_inspection_deviations (GRANT ... TO anon)
-- so all four regressed to definer semantics with a live anon read path.
-- scripts/check-view-invoker.mjs (added alongside this migration) blocks the
-- regression class from here on.
--
-- Validated on prod 2026-08-07 BEFORE flipping: the live pg_get_viewdef of
-- each view was inlined (nested view expanded) and run under impersonated
-- real users (set local role authenticated + request.jwt.claims), then
-- EXCEPT ALL'd both directions against the current definer output.
--   v_uir_shortfall_daily, v_uir_deviations, v_inspection_deviations:
--   0/0 for super-admin, admin, and supervisor+SA callers. Every active SA
--   also holds the supervisor role, so all reachable callers hit the
--   read-all RLS branches of guard_soundoffs / guard_uirs /
--   sa_inspections_*; the deviations routes redirect plain guards away.
-- ALTER VIEW ... SET is used instead of CREATE OR REPLACE so the definition
-- itself cannot drift — the exact failure mode being fixed.

alter view public.v_uir_shortfall_daily set (security_invoker = true);
alter view public.v_uir_deviations set (security_invoker = true);
alter view public.v_inspection_deviations set (security_invoker = true);
alter view public.v_user_last_activity set (security_invoker = true);

-- Close the anon read path (REVOKE ALL also clears the inert write bits the
-- default public-schema grant handed out).
revoke all on public.v_uir_shortfall_daily from anon;
revoke all on public.v_uir_deviations from anon;
revoke all on public.v_inspection_deviations from anon;
revoke all on public.v_user_last_activity from anon;

grant select on public.v_uir_shortfall_daily to authenticated, service_role;
grant select on public.v_uir_deviations to authenticated, service_role;
grant select on public.v_inspection_deviations to authenticated, service_role;

-- v_user_last_activity goes service-role-only (v_manhour_archive precedent):
-- audit_log's RLS policy subqueries auth.users, and policy expressions run
-- with the caller's privileges, so ANY authenticated read of this view under
-- invoker semantics raises 42501 rather than filtering. Both app call sites
-- prefer the service-role client and now skip the read entirely when no admin
-- client is configured.
revoke all on public.v_user_last_activity from authenticated;
grant select on public.v_user_last_activity to service_role;
