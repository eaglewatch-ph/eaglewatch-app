-- Tighten the two admin-triggered recompute RPCs that had NO internal
-- authorization check and did not read auth.uid() (verified against the live
-- function bodies). Their app call sites are now routed through the
-- service-role admin client behind requireSupervisorOrAdmin / requireSAScope
-- gates, so dropping the `authenticated` EXECUTE grant removes the
-- /rest/v1/rpc/* attack surface without any behavior change.
--
-- The other four admin-mutation SECURITY DEFINER functions flagged by lint
-- 0029 (dmc_regenerate, materialize_one_request, detachment_posts_swap_order,
-- sa_save_duty_shift) are LEFT authenticated-executable on purpose: each one
-- self-authorizes internally via auth.uid() (raises 'not authorized' /
-- 'admin role required' / 'Forbidden' for non-admin / out-of-scope callers),
-- so they are not an actual gap and routing them through service-role would
-- break their own checks (auth.uid() would be null).

revoke execute on function public.compute_demand_snapshot(p_date date) from public, anon, authenticated;
grant  execute on function public.compute_demand_snapshot(p_date date) to service_role;

revoke execute on function public.recompute_dtr_flags(p_detachment_id uuid, p_work_date date) from public, anon, authenticated;
grant  execute on function public.recompute_dtr_flags(p_detachment_id uuid, p_work_date date) to service_role;
