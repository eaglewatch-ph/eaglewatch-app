-- Harden v_manhour_archive's access. The lookup reads this view ONLY via the
-- service-role admin client, behind a requireAdmin page. But a plain (definer-
-- rights) view + the public-schema default grants meant anon/authenticated held
-- SELECT and could read ALL manhour_documents + dmc_documents rows through the
-- view, bypassing the base tables' RLS. Two fixes:
--   1. security_invoker=true  → the view applies the CALLER's RLS on the base
--      tables (defense-in-depth if a grant ever slips back in).
--   2. revoke anon + authenticated → only service_role (the admin client) reads
--      the view; no anon/authenticated API key can.
ALTER VIEW public.v_manhour_archive SET (security_invoker = true);
REVOKE SELECT ON public.v_manhour_archive FROM anon;
REVOKE SELECT ON public.v_manhour_archive FROM authenticated;
GRANT SELECT ON public.v_manhour_archive TO service_role;
